/**
 * Signing in from a workspace (`sign-in.ts` in protocol-runtime): the way back. A tool in a workspace waits on its own
 * computer for the browser to come back to an address there (`http://127.0.0.1:<port>/…`). When you choose Open the page
 * on its card in GitSpace, this extension opens the provider's page in a new tab and stops that one address in it before
 * Chrome connects anywhere: with a blocking rule, which Chrome applies itself and which, unlike a redirect, leaves the
 * address out of its history. The address goes back to the card that asked, which sends it; the tab then shows this
 * extension's own page, which says how it went.
 *
 * Only a page of the account's own site asks (`SIGN_IN_CARD_SCRIPT`), and only from a tab in no workspace group, since
 * agents use those. The rule covers the tab and tabs opened from it and, when the link has a `state`, that address with
 * that `state` in any tab, as when a provider goes on from an email. It goes with the answer, after ten minutes, or when
 * Chrome closes. A provider that posts its answer as a form (Microsoft's) is read as Chrome is about to send it. The
 * address is kept nowhere. It needs neither a pairing nor a connection to GitSpace.
 */

/** A regular expression that matches `text` and nothing else. */
const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');
/** How long a sign-in is watched (`SIGN_IN_TTL_MS`). */
const WATCH_MS = 10 * 60_000;
const STORED = 'signIns';
/** The alarm that ends sign-ins nobody finished. */
export const SIGN_IN_ALARM = 'signIns';
/** The page a tab shows once its address was taken (`SIGN_IN_PAGE_HTML`). */
export const SIGN_IN_PAGE = 'signed-in.html';
/** The addresses a tool waits at, and where Chrome reports what is posted to them (`chrome.webRequest`). */
const ON_THIS_COMPUTER = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):/u;
export const SIGN_IN_FORM_URLS = ['http://127.0.0.1/*', 'http://localhost/*', 'http://[::1]/*'];

/** An address on the tool's computer, as its link names it (`LoopbackAddress`). */
type Address = { host: string; port: number; path: string };
/** One watched sign-in: `card` is the tab whose card asked, `tabs` those that may come back without the link's `state`;
 * `form`: the provider posts its answer. */
type Watch = { id: string; form: boolean; address: Address; state: string | null; program: string; workspace: string; card: number; tabs: number[]; until: number };
/** A tab showing the extension's page for sign-in `id`, whose card has yet to say how it went. */
type Handing = { id: string; tab: number };
type Stored = { watches: Watch[]; handing: Handing[] };

type Rule = { id: number; priority: number; action: { type: 'block' }; condition: { regexFilter: string; isUrlFilterCaseSensitive: true; resourceTypes: ['main_frame']; tabIds?: number[] } };
/** What of Chrome this takes; `chrome` itself in the service worker. */
export type SignInChrome = {
  tabs: { create(options: { url: string; active: boolean; windowId: number }): Promise<{ id?: number }>; update(tabId: number, options: { url: string }): Promise<unknown>; get(tabId: number): Promise<{ url?: string }>; remove(tabId: number): Promise<void>; sendMessage(tabId: number, message: object, options: { frameId: number }): Promise<unknown> };
  declarativeNetRequest: { getSessionRules(): Promise<{ id: number }[]>; updateSessionRules(change: { removeRuleIds: number[]; addRules: Rule[] }): Promise<void>; isRegexSupported(options: { regex: string; isCaseSensitive: boolean }): Promise<{ isSupported: boolean }> };
  storage: { session: { get(key: string): Promise<Record<string, unknown>>; set(values: Record<string, unknown>): Promise<void> } };
  permissions: { contains(permissions: { origins: string[] }): Promise<boolean> };
  alarms: { create(name: string, options: { when: number }): unknown };
  runtime: { getURL(path: string): string };
};
/** The tab a card is in, as Chrome names the sender of its message. */
export type CardTab = { id: number; windowId: number };
export type SignInReply = { ready: boolean; watching: string[] } | { opened: true } | { error: string } | Record<string, never>;

function readAddress(value: unknown): Address | null {
  if (typeof value !== 'object' || value === null || !('host' in value) || !('port' in value) || !('path' in value)) return null;
  const { host, port, path } = value;
  return typeof host === 'string' && ['127.0.0.1', 'localhost', '[::1]'].includes(host) && typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65_536
    && typeof path === 'string' && path.startsWith('/') && path.length <= 2048 ? { host, port, path } : null;
}
const short = (value: unknown, otherwise: string) => typeof value === 'string' && value ? value.slice(0, 120) : otherwise;

export class ChromeSignIns {
  private changing: Promise<unknown> = Promise.resolve();
  /** `usedByAgents`: whether a tab is in a workspace group. */
  constructor(private readonly chrome: SignInChrome, private readonly usedByAgents: (tabId: number) => Promise<boolean>) {}

  /** Runs `change` on what is watched, one at a time, and keeps what it leaves with the rules for it. */
  private change<T>(change: (stored: Stored) => T | Promise<T>): Promise<T> {
    const step = this.changing.then(async () => {
      const stored = await this.read(), before = JSON.stringify(stored);
      const result = await change(stored);
      if (JSON.stringify(stored) !== before) await this.keep(stored);
      return result;
    });
    this.changing = step.catch(() => {});
    return step;
  }
  private async read(): Promise<Stored> {
    const found = (await this.chrome.storage.session.get(STORED))[STORED];
    // Only `keep` writes there, and Chrome empties it when it closes or this extension reloads.
    return typeof found === 'string' ? JSON.parse(found) : { watches: [], handing: [] };
  }
  private async keep(stored: Stored): Promise<void> {
    const addRules: Rule[] = [];
    for (const { form, address: { host, port, path }, state, tabs } of stored.watches) {
      // Only the answer has something after the address; a form is posted to the address itself.
      const address = `^${literal(`http://${host}:${port}${path}`)}${form ? '(\\?|$)' : '\\?'}`;
      const rule = (regexFilter: string, tabIds?: number[]): Rule => ({ id: addRules.length + 1, priority: 1, action: { type: 'block' }, condition: { regexFilter, isUrlFilterCaseSensitive: true, resourceTypes: ['main_frame'], ...tabIds ? { tabIds } : {} } });
      if (tabs.length) addRules.push(rule(address, tabs));
      const withState = state && !form ? `${address}([^#]*&)?state=${literal(encodeURIComponent(state))}(&|#|$)` : null;
      if (withState && (await this.chrome.declarativeNetRequest.isRegexSupported({ regex: withState, isCaseSensitive: true })).isSupported) addRules.push(rule(withState));
    }
    const removeRuleIds = (await this.chrome.declarativeNetRequest.getSessionRules()).map(({ id }) => id);
    await this.chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules });
    await this.chrome.storage.session.set({ [STORED]: JSON.stringify(stored) });
    if (stored.watches.length) this.chrome.alarms.create(SIGN_IN_ALARM, { when: Math.min(...stored.watches.map(({ until }) => until)) });
  }

  /** Whether a sign-in is watched or being handed over: the worker doesn't reload into a newer build meanwhile. */
  async busy(): Promise<boolean> { const { watches, handing } = await this.read(); return watches.length > 0 || handing.length > 0; }

  /** Answers a message of the card script in `tab`'s main frame, on the account's own site. */
  async message(tab: CardTab, message: unknown): Promise<SignInReply> {
    if (typeof message !== 'object' || message === null || !('op' in message)) return {};
    if (message.op === 'ready') {
      // Restricted to some sites, this extension neither stops nor reads an address on this computer.
      const ready = await this.chrome.permissions.contains({ origins: ['<all_urls>'] }) && !await this.usedByAgents(tab.id);
      return { ready, watching: ready ? (await this.read()).watches.filter(({ card, until }) => card === tab.id && until > Date.now()).map(({ id }) => id) : [] };
    }
    if (!('id' in message) || typeof message.id !== 'string' || message.id.length > 64) return {};
    const { id } = message;
    if (message.op === 'open') return this.open(tab, id, message);
    if (message.op === 'result' && 'said' in message) await this.said(id, short(message.said, ''));
    if (message.op === 'stop') await this.change(stored => { stored.watches = stored.watches.filter(watch => watch.id !== id); });
    return {};
  }

  private async open(card: CardTab, id: string, asked: { op?: unknown; url?: unknown; form?: unknown; address?: unknown; state?: unknown; program?: unknown; workspace?: unknown }): Promise<SignInReply> {
    const url = typeof asked.url === 'string' ? URL.parse(asked.url) : null, address = readAddress(asked.address);
    if (url?.protocol !== 'https:' || !address) return { error: 'This page can’t be opened' };
    if (await this.usedByAgents(card.id)) return { error: 'Agents use this tab' };
    // The rule stands before the tab goes anywhere.
    const { id: tab } = await this.chrome.tabs.create({ url: 'about:blank', active: true, windowId: card.windowId });
    if (tab === undefined) return { error: 'Chrome opened no tab' };
    try {
      await this.change(stored => {
        const earlier = stored.watches.find(watch => watch.id === id)?.tabs ?? [];
        stored.watches = [...stored.watches.filter(watch => watch.id !== id && watch.until > Date.now()), {
          id, form: asked.form === true, address, state: typeof asked.state === 'string' ? asked.state : null, program: short(asked.program, 'The program'), workspace: short(asked.workspace, 'your workspace'),
          card: card.id, tabs: [...earlier, tab], until: Date.now() + WATCH_MS,
        }];
      });
      await this.chrome.tabs.update(tab, { url: url.href });
    } catch (error) {
      await this.chrome.tabs.remove(tab).catch(() => {});
      throw error;
    }
    return { opened: true };
  }

  /** A tab goes to `text`: the address of a watched sign-in goes to its card, once. */
  async navigated(tab: number, text: string): Promise<void> {
    const url = ON_THIS_COMPUTER.test(text) ? URL.parse(text) : null;
    if (url && url.search.length > 1) await this.answered(tab, url, null);
  }
  /** A page in `tab` posts a form to `text`, as `chrome.webRequest` names it: the answer of a provider that sends it so. */
  async posted(tab: number, text: string, body: { formData?: Record<string, unknown[]>; raw?: { bytes?: ArrayBuffer }[] } | undefined): Promise<void> {
    const url = ON_THIS_COMPUTER.test(text) ? URL.parse(text) : null;
    if (!url || !body) return;
    const form = body.formData ? new URLSearchParams(Object.entries(body.formData).flatMap(([name, values]) => values.map(value => [name, String(value)])))
      : new URLSearchParams((body.raw ?? []).map(({ bytes }) => new TextDecoder().decode(bytes)).join(''));
    if (form.size > 0) await this.answered(tab, url, form);
  }
  private async answered(tab: number, url: URL, form: URLSearchParams | null): Promise<void> {
    const values = form ?? url.searchParams;
    const watch = await this.change(stored => {
      const found = stored.watches.find(({ form: posts, address, state, tabs, until }) => until > Date.now() && posts === (form !== null) && url.hostname === address.host && url.port === String(address.port) && url.pathname === address.path
        && (state === null ? tabs.includes(tab) : values.get('state') === state));
      if (!found) return null;
      stored.watches = stored.watches.filter(other => other !== found);
      stored.handing = [...stored.handing.filter(other => other.id !== found.id), { id: found.id, tab }];
      return found;
    });
    if (!watch) return;
    await this.show(tab, `Handing the answer to ${watch.program} in ${watch.workspace}…`, true);
    const signInAnswer = { id: watch.id, address: `${url.origin}${url.pathname}${url.search}`, ...form ? { form: form.toString() } : {} };
    const taken = !await this.usedByAgents(watch.card) && await this.chrome.tabs.sendMessage(watch.card, { signInAnswer }, { frameId: 0 }).catch(() => false);
    if (taken !== true) await this.said(watch.id, `${watch.program} got no answer: its card is no longer open in GitSpace. Go back to ${watch.workspace} there and choose Open again.`);
  }

  /** Says in the sign-in's tab how it went, in its card's words. */
  private async said(id: string, text: string): Promise<void> {
    const handing = await this.change(stored => {
      const found = stored.handing.find(entry => entry.id === id);
      stored.handing = stored.handing.filter(entry => entry !== found);
      return found;
    });
    // You may have gone on in that tab.
    if (handing && (await this.chrome.tabs.get(handing.tab).catch(() => null))?.url?.startsWith(this.chrome.runtime.getURL(SIGN_IN_PAGE))) await this.show(handing.tab, text, false);
  }
  private show(tab: number, text: string, waiting: boolean): Promise<unknown> {
    return this.chrome.tabs.update(tab, { url: `${this.chrome.runtime.getURL(SIGN_IN_PAGE)}?${new URLSearchParams({ said: text, ...waiting ? { waiting: '1' } : {} })}` }).catch(() => {});
  }

  /** A tab opened from a watched one is watched too: some providers go on in a new tab. Chrome names an opener also for
   * a new tab you open while you look at one, which shows a page of its own. */
  async created(tab: { id?: number; openerTabId?: number; pendingUrl?: string }): Promise<void> {
    const { id, openerTabId, pendingUrl = '' } = tab;
    if (id === undefined || openerTabId === undefined || pendingUrl.startsWith('chrome:')) return;
    await this.change(stored => { for (const watch of stored.watches) if (watch.tabs.includes(openerTabId)) watch.tabs.push(id); });
  }
  async removed(tab: number): Promise<void> {
    await this.change(stored => {
      for (const watch of stored.watches) watch.tabs = watch.tabs.filter(id => id !== tab);
      stored.handing = stored.handing.filter(entry => entry.tab !== tab);
    });
  }
  /** Ends what waited ten minutes. */
  async expire(): Promise<void> { await this.change(stored => { stored.watches = stored.watches.filter(({ until }) => until > Date.now()); }); }
}

/**
 * `sign-in-card.js`, in the pages of the account's own site: passes messages between a card there and the service
 * worker. A page asks with a window message that brings a `MessagePort`; everything after goes through that port, so an
 * address never passes the window, where other scripts listen. The page answers an address with `{ taken }`.
 */
export const SIGN_IN_CARD_SCRIPT = `(() => {
  const ports = new Set();
  addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin || event.data?.gitspaceSignIn !== 'connect' || !event.ports[0]) return;
    const port = event.ports[0];
    ports.add(port);
    port.onmessage = ({ data }) => {
      const answer = reply => port.postMessage({ n: data.n, reply });
      // This extension was updated or turned off since: sending throws.
      try { chrome.runtime.sendMessage({ signIn: data.message }).then(answer, () => answer(null)); } catch { ports.delete(port); answer(null); }
    };
  });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || !message?.signInAnswer) return;
    if (!ports.size) { respond(false); return; }
    for (const port of ports) port.postMessage({ answer: message.signInAnswer });
    respond(true);
  });
})();
`;

export const SIGN_IN_PAGE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>GitSpace</title><style>
:root { color-scheme: light dark; --page: #fafafa; --card: #fff; --text: #171717; --line: #e5e5e5; }
@media (prefers-color-scheme: dark) { :root { --page: #171717; --card: #262626; --text: #fafafa; --line: #404040; } }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--page); color: var(--text); font: 15px/1.6 Inter, system-ui, sans-serif; }
main { box-sizing: border-box; width: min(28rem, calc(100vw - 2rem)); padding: 1.25rem 1.5rem; border: 1px solid var(--line); border-radius: 12px; background: var(--card); overflow-wrap: anywhere; }
h1 { margin: 0 0 .25rem; font-size: 15px; font-weight: 600; } p { margin: 0; }
</style></head><body><main><h1>GitSpace</h1><p role="status" id="said"></p></main><script src="signed-in.js"></script></body></html>`;
/** `signed-in.js`: the page's text. A card that never said how it went leaves the tab saying where to look. */
export const SIGN_IN_PAGE_SCRIPT = `const query = new URLSearchParams(location.search), said = document.getElementById('said');
said.textContent = query.get('said');
if (query.has('waiting')) setTimeout(() => { said.textContent = 'GitSpace hasn’t said how it went. Look at the workspace there.'; }, 60_000);
`;
