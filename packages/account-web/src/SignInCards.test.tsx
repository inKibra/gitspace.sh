// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { NeedsYouItem } from '@gitspace/protocol/rpc-contract';
import { RuntimeScriptPromptViewSchema } from '@gitspace/protocol-runtime/secure-input';
import { SIGN_IN_API_PATH, SignInPageRequestSchema, type SignInPageRequest } from '@gitspace/protocol-runtime/sign-in';
import { InboxSourcesContext } from './inbox/data.js';
import type { AccountItem, InboxSources } from './inbox/model.js';
import { AccountRow } from './inbox/rows.js';
import { SignInCards } from './SignInCards.js';

// The card's signed fetch, answered by each test.
const api = vi.hoisted(() => ({ handle: async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => { throw new Error('No API in this test'); } }));
vi.mock('./device.js', () => ({
  DeviceRejectedError: class extends Error {}, loadDevice: async () => null,
  createDeviceSignedFetch: () => (input: RequestInfo | URL, init?: RequestInit) => api.handle(input, init),
}));
vi.mock('./rpc-client.js', () => ({ rpcClient: {} }));

type SignIn = Extract<NeedsYouItem, { kind: 'sign-in' }>['signIn'];
const id = '00000000-0000-4000-8000-000000000001';
const ask: NonNullable<SignIn['ask']> = { id, site: 'dash.cloudflare.example', way: 'address', program: 'wrangler', command: 'npx wrangler login', why: 'To deploy the menu, I need you to sign in to Cloudflare.', opened: false };
const back = 'http://127.0.0.1:8976/oauth/callback?code=code-worth-a-login&state=s';
let container: HTMLDivElement, root: Root;
let requests: SignInPageRequest[];
let reply: { status: number; body: object };
/** The tab a click opened, as far as the card uses it. */
let tab: { closed: boolean; opener: unknown; links: { href: string; rel: string }[] } | null;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  requests = [];
  tab = null;
  reply = { status: 200, body: { status: 'ok', value: { outcome: 'open', url: 'https://dash.cloudflare.example/oauth2/auth' } } };
  api.handle = async (input, init) => {
    expect(String(input)).toBe(SIGN_IN_API_PATH);
    requests.push(SignInPageRequestSchema.parse(JSON.parse(String(init?.body))));
    return Response.json(reply.body, { status: reply.status });
  };
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); extension = null; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** The extension's script on this page: the port it was given, and what it answers (null: there is no extension). The
 * page connects once, with its first card. */
let port: MessagePort | null = null;
let extension: ((message: { op: string }) => object) | null = null;
// happy-dom's `MessagePort` isn't the class of the ports Node makes.
const isPort = (value: unknown): value is MessagePort => typeof value === 'object' && value !== null && 'postMessage' in value;
vi.spyOn(window, 'postMessage').mockImplementation((...sent: unknown[]) => {
  const [given] = Array.isArray(sent[2]) ? sent[2] : [];
  port = isPort(given) ? given : null;
  if (port) port.onmessage = ({ data }) => { if (extension) port?.postMessage({ n: data.n, reply: extension(data.message) }); };
});
// React applies what an `act` changed once it ends, so each look is after one.
const heard = (done: () => boolean) => vi.waitFor(async () => { await act(async () => {}); if (!done()) throw new Error('Not yet'); });

const shown = async (change: Partial<NonNullable<SignIn['ask']>> | null = {}, place: Partial<SignIn> = {}, terminal: string | null = null) => {
  const signIn: SignIn = { person: { principalId: 'maya', name: 'Maya' }, workspaceId: 'menu', workspace: 'Menu', machine: 'Studio', conversationId: 'main', terminal: null, expiresAt: new Date(Date.now() + 600_000).toISOString(), signsIn: true, ask: change === null ? null : { ...ask, ...change }, ...place };
  const item: NeedsYouItem = { id: 'row-1', kind: 'sign-in', projectId: 'storefront', since: new Date().toISOString(), updatedAt: new Date().toISOString(), count: 1, signIn };
  const sources: InboxSources = { rows: [], directory: null, incidents: [], topics: new Map(), dismissedMachines: new Set(), viewer: 'maya', managesStorage: false, waits: null, reviews: [], needsYou: { items: [item], notices: [], settings: [], unread: [] }, sponsors: new Map() };
  await act(async () => root.render(<InboxSourcesContext.Provider value={sources}><SignInCards workspaceId="menu" terminal={terminal} /></InboxSourcesContext.Provider>));
};
const text = () => container.textContent ?? '';
const button = (label: string) => [...container.querySelectorAll('button')].find(entry => entry.textContent?.trim() === label || entry.getAttribute('aria-label') === label);
const click = (label: string) => act(async () => { button(label)?.click(); });
function browserOpensTabs() {
  const opened: NonNullable<typeof tab> = { closed: false, opener: window, links: [] };
  tab = opened;
  vi.spyOn(window, 'open').mockImplementation(() => {
    const page = document.implementation.createHTMLDocument('');
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { opened.links.push({ href: this.href, rel: this.rel }); });
    return new Proxy(window, { get: (_target, name) => name === 'document' ? page : name === 'close' ? () => { opened.closed = true; } : undefined, set: (_target, name, value: unknown) => { if (name === 'opener') opened.opener = value; return true; } });
  });
}
async function paste(address: string) {
  const input = container.querySelector('input');
  if (!input) throw new Error('No field to paste into');
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, address); input.dispatchEvent(new Event('input', { bubbles: true })); });
}

it('names the command and the site, says what one gives away and quotes the agent, before anything opens', async () => {
  await shown();
  expect(container.querySelector('[data-sign-in-command]')?.textContent).toBe('npx wrangler login');
  expect(container.querySelector('[data-sign-in-site]')?.textContent).toBe('dash.cloudflare.example');
  expect(container.querySelector('[data-sign-in-why]')?.textContent).toBe('Why, in the agent’s words: “To deploy the menu, I need you to sign in to Cloudflare.”');
  expect(text()).toContain('If you sign in there, this command can use your account there, and so can everything else that runs in Menu.');
  expect(text()).toContain('If you’re signed in there already, opening the page can be enough.');
  expect(container.querySelector('input')).toBeNull();
  expect(requests).toEqual([]);
});

it('opens the page in a tab that knows nothing of GitSpace', async () => {
  browserOpensTabs();
  await shown();
  await click('Open the page');
  expect(requests).toEqual([{ op: 'open', id }]);
  expect(tab).toEqual({ closed: false, opener: null, links: [{ href: 'https://dash.cloudflare.example/oauth2/auth', rel: 'noreferrer' }] });
});

it('closes the empty tab when the program stopped waiting, and says so', async () => {
  browserOpensTabs();
  reply = { status: 410, body: { status: 'error', error: { code: 'SIGN_IN_STOPPED', message: 'wrangler stopped waiting. Start it again.' } } };
  await shown();
  await click('Open the page');
  expect(tab?.closed).toBe(true);
  expect(text()).toBe('Wrangler stopped waiting. Start it again.');
});

it('links to the page when the browser stops the tab', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  await shown();
  await click('Open the page');
  const link = container.querySelector('a');
  expect([link?.href, link?.rel, link?.target]).toEqual(['https://dash.cloudflare.example/oauth2/auth', 'noopener noreferrer', '_blank']);
});

it('sends the pasted address once and keeps nothing of it; a wrong one is said and the card stays', async () => {
  await shown({ opened: true });
  expect(text()).toContain('If the last page doesn’t load, copy its whole address and paste it here.');
  reply = { status: 400, body: { status: 'error', error: { code: 'SIGN_IN_WRONG_ADDRESS', message: 'That address is from another sign-in.' } } };
  await paste('http://127.0.0.1:8976/oauth/callback?code=x&state=other');
  await click('Send');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('That address is from another sign-in.');
  expect(container.querySelector('input')?.value).toBe('');
  reply = { status: 200, body: { status: 'ok', value: { outcome: 'sent', ok: true } } };
  await paste(back);
  await click('Send');
  expect(requests.at(-1)).toEqual({ op: 'answer', id, address: back });
  expect(text()).toBe('wrangler has the answer. You can close the tab you signed in on.');
  expect(container.innerHTML).not.toContain('code-worth-a-login');
  await click('Close');
  expect(text()).toBe('');
});

it('a page that posts its answer needs the extension or a code', async () => {
  await shown({ way: 'form' });
  expect(button('Open the page')).toBeUndefined();
  expect(text()).toContain('needs the GitSpace extension in Chrome');
  expect(text()).toContain('--use-device-code');
});

it('a page that doesn’t answer the program is only opened, and its card says no more than is true there', async () => {
  browserOpensTabs();
  await shown({ way: 'none', site: 'github.example', program: 'gh', command: 'gh pr view --web', why: null }, { signsIn: false });
  expect(text()).toContain('The agent’s command wants to open a page');
  expect(text()).toContain('If it asks you to allow something or to enter a code, this command can then use your account there');
  expect(text().toLowerCase()).not.toContain('sign in');
  await click('Open the page');
  expect(tab?.links).toHaveLength(1);
  expect(requests).toEqual([{ op: 'open', id }, { op: 'decline', id }]);
  expect(text()).toBe('');
});

it('declines; a terminal’s card is only closed once its page was opened', async () => {
  reply = { status: 200, body: { status: 'ok', value: { outcome: 'declined' } } };
  await shown();
  await click('Not now');
  expect(requests).toEqual([{ op: 'decline', id }]);
  expect(text()).toBe('Not signed in.');
  await click('Close');
  await shown({ id: '00000000-0000-4000-8000-000000000002', command: null, why: null, opened: true }, { terminal: 'shell-1', conversationId: null }, 'shell-1');
  await click('Close');
  expect(text()).toBe('');
});

it('with the extension the page opens there and its address goes to the program by itself; the tab hears how it went', async () => {
  const link = `https://dash.cloudflare.example/oauth2/auth?${new URLSearchParams({ redirect_uri: 'http://127.0.0.1:8976/oauth/callback', state: 's' })}`;
  reply = { status: 200, body: { status: 'ok', value: { outcome: 'open', url: link } } };
  const opens = vi.spyOn(window, 'open'), told: unknown[] = [];
  extension = message => { told.push(message); return message.op === 'ready' ? { ready: true, watching: [] } : message.op === 'open' ? { opened: true } : {}; };
  await shown();
  await heard(() => told.length === 1);
  await click('Open the page');
  await shown({ opened: true });
  await heard(() => text().includes('Sign in on the page that opened. wrangler goes on by itself.'));
  expect(opens).not.toHaveBeenCalled();
  expect(container.querySelector('input')).toBeNull();
  expect(told.at(-1)).toEqual({ op: 'open', id, url: link, form: false, address: { host: '127.0.0.1', port: 8976, path: '/oauth/callback' }, state: 's', program: 'wrangler', workspace: 'Menu' });

  // An answer GitSpace can't pass on now is said in both places, and the card asks for the address.
  reply = { status: 502, body: { status: 'error', error: { code: 'SIGN_IN_UNREACHABLE', message: 'GitSpace can’t reach Studio just now. Try again.' } } };
  port?.postMessage({ answer: { id, address: back } });
  await heard(() => told.length === 3);
  expect(told.at(-1)).toEqual({ op: 'result', id, said: 'GitSpace can’t reach Studio just now. Try again.' });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('GitSpace can’t reach Studio just now. Try again.');
  expect(container.querySelector('input')).not.toBeNull();

  reply = { status: 200, body: { status: 'ok', value: { outcome: 'sent', ok: true } } };
  port?.postMessage({ answer: { id, address: back } });
  await heard(() => told.length === 4);
  expect(requests.at(-1)).toEqual({ op: 'answer', id, address: back });
  expect(told.at(-1)).toEqual({ op: 'result', id, said: 'wrangler has the answer. You can close this tab.' });
  expect(text()).toBe('wrangler has the answer.');

  // An answer whose card isn't shown any more is sent nowhere, and its tab says what to do.
  await act(async () => root.render(null));
  port?.postMessage({ answer: { id, address: back } });
  await heard(() => told.length === 5);
  expect(told.at(-1)).toEqual({ op: 'result', id, said: 'GitSpace shows another page now, so nothing was sent. Go back to the workspace there and choose Open again.' });
  expect(requests.filter(({ op }) => op === 'answer')).toHaveLength(2);
});

it('links to the page when the extension opens no tab', async () => {
  extension = message => message.op === 'ready' ? { ready: true, watching: [] } : { error: 'Agents use this tab' };
  await shown();
  await heard(() => true);
  await click('Open the page');
  await heard(() => container.querySelector('a') !== null);
  expect(container.querySelector('a')?.href).toBe('https://dash.cloudflare.example/oauth2/auth');
});

it('with the extension a page that posts its answer opens too, and the form goes with the address', async () => {
  const address = 'http://localhost:8400/', link = `https://login.example/authorize?${new URLSearchParams({ redirect_uri: address, response_mode: 'form_post', state: 's' })}`;
  reply = { status: 200, body: { status: 'ok', value: { outcome: 'open', url: link } } };
  extension = message => message.op === 'ready' ? { ready: true, watching: [] } : message.op === 'open' ? { opened: true } : {};
  await shown({ way: 'form' });
  await heard(() => button('Open the page') !== undefined);
  await click('Open the page');
  await shown({ way: 'form', opened: true });
  await heard(() => text().includes('goes on by itself'));
  reply = { status: 200, body: { status: 'ok', value: { outcome: 'sent', ok: true } } };
  port?.postMessage({ answer: { id, address, form: 'code=c&state=s' } });
  await heard(() => text() === 'wrangler has the answer.');
  expect(requests.at(-1)).toEqual({ op: 'answer', id, address, form: 'code=c&state=s' });
});

it('everybody else reads whom the workspace waits for; a terminal’s stands at that terminal; one that is over stands nowhere', async () => {
  await shown(null);
  expect(text()).toBe('Waits for Maya to sign in');
  await shown(null, { signsIn: false });
  expect(text()).toBe('Waits for Maya to open a page');
  expect(container.querySelector('button')).toBeNull();
  await shown({ command: null, why: null }, { terminal: 'shell-1', conversationId: null });
  expect(text()).toBe('');
  await shown({ command: null, why: null }, { terminal: 'shell-1', conversationId: null }, 'shell-1');
  expect(container.querySelector('[data-sign-in-command]')?.textContent).toBe('wrangler');
  await shown({}, { workspaceId: 'another' });
  expect(text()).toBe('');
  await shown({}, { expiresAt: new Date(Date.now() - 1).toISOString() });
  expect(text()).toBe('');
});

it('shows what an approved script asks the viewer in this workspace over the composer, until it expires, and answers it on its own page', async () => {
  const prompt = (change: object): NeedsYouItem => ({ id: `row-${JSON.stringify(change)}`, kind: 'script-prompt', projectId: 'storefront', since: new Date().toISOString(), updatedAt: new Date().toISOString(), count: 1, scriptPrompt: {
    runId: 'run', step: 0, script: 'aws-login', n: 1, prompt: 'AWS_CODE', label: 'The code from your phone', kind: 'code', workspaceId: 'menu', workspace: 'Menu', url: 'https://riverbend.example/secure-input/made-up/prompt', expiresAt: new Date(Date.now() + 600_000).toISOString(), ...change,
  } });
  const render = async (terminal: string | null) => {
    const sources: InboxSources = { rows: [], directory: null, incidents: [], topics: new Map(), dismissedMachines: new Set(), viewer: 'maya', managesStorage: false, waits: null, reviews: [], needsYou: { items: [prompt({}), prompt({ workspaceId: 'ovens' }), prompt({ expiresAt: new Date(Date.now() - 1_000).toISOString() })], notices: [], settings: [], unread: [] }, sponsors: new Map() };
    await act(async () => root.render(<InboxSourcesContext.Provider value={sources}><SignInCards workspaceId="menu" terminal={terminal} /></InboxSourcesContext.Provider>));
  };
  await render('main');
  expect(text()).toBe('');
  await render(null);
  expect(container.querySelectorAll('[data-script-prompt]')).toHaveLength(1);
  expect(text()).toContain('aws-login asks: The code from your phone');
  const opened = vi.spyOn(window, 'open').mockReturnValue(null);
  await click('Answer');
  expect(opened.mock.calls).toEqual([['https://riverbend.example/secure-input/made-up/prompt', '_blank', 'noopener']]);
});

it('in a line of the Inbox a sign-in is its card, answered there, and a script’s question its field', async () => {
  const signIn: SignIn = { person: { principalId: 'maya', name: 'Maya' }, workspaceId: 'menu', workspace: 'Menu', machine: 'Studio', conversationId: 'main', terminal: null, expiresAt: new Date(Date.now() + 600_000).toISOString(), signsIn: true, ask };
  const at = new Date().toISOString(), row = { projectId: 'storefront', since: at, updatedAt: at, count: 1 }, wanted = { ...row, id: 'a', kind: 'sign-in' as const, signIn };
  let waiting: NeedsYouItem[] = [];
  const line = (item: AccountItem) => act(async () => root.render(<InboxSourcesContext.Provider value={{ rows: [], directory: null, incidents: [], topics: new Map(), dismissedMachines: new Set(), viewer: 'maya', managesStorage: false, waits: null, reviews: [], needsYou: { items: waiting, notices: [], settings: [], unread: [] }, sponsors: new Map() }}><AccountRow key={item.key} item={item} onOpen={() => {}} /></InboxSourcesContext.Provider>));
  // Answered by a browser on the tool's own computer, it waits no longer.
  await line({ key: 'a', kind: 'sign-in', projectId: 'storefront', stale: false, item: wanted });
  expect(text()).toBe('Nothing waits for you at dash.cloudflare.example any more.');
  waiting = [wanted];
  await line({ key: 'a', kind: 'sign-in', projectId: 'storefront', stale: false, item: wanted });
  expect(container.querySelector('[data-sign-in-site]')?.textContent).toBe('dash.cloudflare.example');
  reply = { status: 200, body: { status: 'ok', value: { outcome: 'declined' } } };
  await click('Not now');
  await heard(() => text() === 'Not signed in.');
  expect(requests).toEqual([{ op: 'decline', id }]);
  const asked: unknown[] = [], promptId = 'p'.repeat(43);
  api.handle = async (_input, init) => {
    asked.push(JSON.parse(String(init?.body)));
    return Response.json({ status: 'ok', value: RuntimeScriptPromptViewSchema.parse({ id: promptId, state: 'open', script: 'aws-login', n: 1, workspace: 'Menu', machine: 'Studio', expiresAt: signIn.expiresAt, passkey: false, prompt: { name: 'AWS_CODE', label: 'The code from your phone', kind: 'code', choices: [] }, link: null, unlocks: ['AWS'] }) });
  };
  const scriptPrompt = { runId: 'run', step: 0, script: 'aws-login', n: 1, prompt: 'AWS_CODE', label: 'The code from your phone', kind: 'code' as const, workspaceId: 'menu', workspace: 'Menu', url: `https://riverbend.example/secure-input/${promptId}/prompt`, expiresAt: signIn.expiresAt };
  await line({ key: 'b', kind: 'script-prompt', projectId: 'storefront', stale: false, item: { ...row, id: 'b', kind: 'script-prompt', scriptPrompt } });
  await heard(() => container.querySelector('input[type=password]') !== null);
  expect(asked[0]).toEqual({ op: 'promptView', id: promptId });
  expect(text()).toContain('Then AWS is unlocked for commands in your turns');
});
