// The way back of a sign-in in Chrome (`src/sign-in.ts`): which address its rules stop, whose card gets it, and that it
// gets it once. `scripts/e2e-sign-in.ts` checks in a real Chrome that the rules stop it before Chrome connects.
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { ChromeSignIns, type SignInChrome } from '../src/sign-in.js';

afterEach(() => { setSystemTime(); });

const CARD = { id: 1, windowId: 4 };
const PAGE = 'https://login.example/authorize';
const BACK = 'http://127.0.0.1:8976/oauth/callback?code=code-worth-a-login&state=a%2Bb';
const asked = { op: 'open', id: 'one', url: PAGE, address: { host: '127.0.0.1', port: 8976, path: '/oauth/callback' }, state: 'a+b', program: 'wrangler', workspace: 'Menu' };

/** A Chrome that keeps what it is told. `agents`: the tabs in workspace groups; `card(message)`: what the card's page answers. */
function chromeWith(options: { agents?: number[]; everySite?: boolean; card?: (message: object) => unknown } = {}) {
  const urls = new Map<number, string>([[1, 'https://riverbend.gitspace.example/']]), session = new Map<string, unknown>();
  const said: object[] = [], order: string[] = [];
  let rules: Parameters<SignInChrome['declarativeNetRequest']['updateSessionRules']>[0]['addRules'] = [], next = 10, alarm = 0;
  const chrome: SignInChrome = {
    tabs: {
      async create({ url, windowId }) { urls.set(++next, url); order.push(`tab ${next} in window ${windowId}`); return { id: next }; },
      async update(tab, { url }) { urls.set(tab, url); order.push(`tab ${tab} to ${url.split('?')[0]}`); },
      async get(tab) { return { url: urls.get(tab) }; },
      async remove(tab) { urls.delete(tab); },
      async sendMessage(tab, message, { frameId }) { said.push({ tab, frameId, message }); return options.card ? options.card(message) : true; },
    },
    declarativeNetRequest: {
      async getSessionRules() { return rules; },
      async updateSessionRules({ removeRuleIds, addRules }) { expect(removeRuleIds).toEqual(rules.map(({ id }) => id)); rules = addRules; order.push(`${rules.length} rules`); },
      async isRegexSupported() { return { isSupported: true }; },
    },
    storage: { session: { async get(key) { return { [key]: session.get(key) }; }, async set(values) { for (const [key, value] of Object.entries(values)) session.set(key, value); } } },
    permissions: { async contains() { return options.everySite ?? true; } },
    alarms: { create(_name, { when }) { alarm = when; } },
    runtime: { getURL: path => `chrome-extension://gitspace/${path}` },
  };
  const make = () => new ChromeSignIns(chrome, async tab => (options.agents ?? []).includes(tab));
  return {
    signIns: make(), make, said, order, urls, session, alarm: () => alarm,
    /** Whether a rule stops `tab` from going to `url`. */
    stops: (tab: number, url: string) => rules.some(({ condition }) => (condition.tabIds?.includes(tab) ?? true) && new RegExp(condition.regexFilter, 'u').test(url)),
    shows: (tab: number) => { const url = new URL(urls.get(tab) ?? 'about:blank'); return { page: `${url.protocol}//${url.host}${url.pathname}`, said: url.searchParams.get('said') }; },
  };
}

test('stops the address before the page opens, in that tab and the tabs it opens, and nothing else', async () => {
  const { signIns, order, stops } = chromeWith();
  expect(await signIns.message(CARD, asked)).toEqual({ opened: true });
  expect(order).toEqual(['tab 11 in window 4', '2 rules', `tab 11 to ${PAGE}`]);
  await signIns.created({ id: 12, openerTabId: 11 });
  await signIns.created({ id: 13, openerTabId: 1 });
  expect([11, 12, 13].map(tab => stops(tab, BACK.replace('a%2Bb', 'other')))).toEqual([true, true, false]);
  // With the link's state it is stopped in every tab, as after a link in an email.
  expect(stops(13, BACK)).toBe(true);
  for (const other of [BACK.replace('8976', '8977'), BACK.replace('/oauth/callback', '/oauth'), BACK.replace('127.0.0.1', 'localhost'), BACK.replace('127.0.0.1', '127x0.0.1'), 'http://127.0.0.1:8976/oauth/callback', PAGE]) expect(stops(11, other)).toBe(false);
});

test('gives the address to the card that asked, once, keeps nothing of it, and says in the tab how it went', async () => {
  const { signIns, make, said, stops, shows, session } = chromeWith();
  await signIns.message(CARD, asked);
  // Chrome may stop the worker between any two steps.
  await make().navigated(11, BACK);
  await make().navigated(11, BACK);
  expect(said).toEqual([{ tab: 1, frameId: 0, message: { signInAnswer: { id: 'one', address: BACK } } }]);
  expect(shows(11)).toEqual({ page: 'chrome-extension://gitspace/signed-in.html', said: 'Handing the answer to wrangler in Menu…' });
  expect(stops(11, BACK)).toBe(false);
  expect(JSON.stringify([...session])).not.toContain('code-worth-a-login');
  expect(await make().busy()).toBe(true);
  await make().message(CARD, { op: 'result', id: 'one', said: 'wrangler has the answer.' });
  expect(shows(11).said).toBe('wrangler has the answer.');
  expect(await make().busy()).toBe(false);
});

test('leaves another sign-in’s answer, and one with no state from another tab', async () => {
  const { signIns, said } = chromeWith();
  await signIns.message(CARD, asked);
  await signIns.navigated(11, BACK.replace('a%2Bb', 'other'));
  expect(said).toEqual([]);
  await signIns.message(CARD, { ...asked, id: 'two', address: { ...asked.address, port: 9000 }, state: null });
  const plain = 'http://127.0.0.1:9000/oauth/callback?code=x';
  await signIns.navigated(11, plain);
  expect(said).toEqual([]);
  await signIns.navigated(12, plain);
  expect(said).toHaveLength(1);
});

test('gives an answer posted as a form to the card, and takes none from an address or another tab’s form', async () => {
  const { signIns, said, stops } = chromeWith(), address = 'http://localhost:8400/', posted = { code: ['code/1'], state: ['a+b'] };
  await signIns.message(CARD, { ...asked, form: true, address: { host: 'localhost', port: 8400, path: '/' } });
  expect([stops(11, address), stops(12, address)]).toEqual([true, false]);
  await signIns.navigated(11, `${address}?code=x&state=a%2Bb`);
  await signIns.posted(11, address, { formData: { ...posted, state: ['other'] } });
  await signIns.posted(11, 'http://localhost:8401/', { formData: posted });
  await signIns.posted(11, address, undefined);
  expect(said).toEqual([]);
  await signIns.posted(11, address, { formData: posted });
  expect(said).toEqual([{ tab: 1, frameId: 0, message: { signInAnswer: { id: 'one', address, form: 'code=code%2F1&state=a%2Bb' } } }]);
});

test('a card that is gone gets nothing, and the tab says what to do', async () => {
  const { signIns, shows } = chromeWith({ card: () => false });
  await signIns.message(CARD, asked);
  await signIns.navigated(11, BACK);
  expect(shows(11).said).toBe('wrangler got no answer: its card is no longer open in GitSpace. Go back to Menu there and choose Open again.');
});

test('opens nothing for a tab agents use, for a page that isn’t https or an address that isn’t on this computer', async () => {
  const agents = chromeWith({ agents: [1] });
  expect(await agents.signIns.message(CARD, { op: 'ready' })).toEqual({ ready: false, watching: [] });
  expect(await agents.signIns.message(CARD, asked)).toHaveProperty('error');
  const { signIns, order } = chromeWith();
  for (const wrong of [{ url: 'http://login.example/' }, { url: 'javascript:alert(1)' }, { address: { ...asked.address, host: 'login.example' } }, { address: { ...asked.address, port: 0 } }, { address: null }]) expect(await signIns.message(CARD, { ...asked, ...wrong })).toHaveProperty('error');
  expect([...agents.order, ...order]).toEqual([]);
  // Limited to some sites, it can't stop the address: the card asks for it instead.
  expect(await chromeWith({ everySite: false }).signIns.message(CARD, { op: 'ready' })).toEqual({ ready: false, watching: [] });
});

test('watches ten minutes, until its card stops it, and tells a reloaded card that it still does', async () => {
  setSystemTime(new Date('2026-12-27T12:00:00Z'));
  const { signIns, stops, said, alarm } = chromeWith();
  await signIns.message(CARD, asked);
  expect(await signIns.message(CARD, { op: 'ready' })).toEqual({ ready: true, watching: ['one'] });
  expect(await signIns.message({ ...CARD, id: 2 }, { op: 'ready' })).toEqual({ ready: true, watching: [] });
  expect(alarm()).toBe(Date.parse('2026-12-27T12:10:00Z'));
  setSystemTime(new Date('2026-12-27T12:10:00Z'));
  await signIns.navigated(11, BACK);
  expect(said).toEqual([]);
  await signIns.expire();
  expect(stops(11, BACK)).toBe(false);
  await signIns.message(CARD, asked);
  await signIns.message(CARD, { op: 'stop', id: 'one' });
  expect(stops(12, BACK)).toBe(false);
});
