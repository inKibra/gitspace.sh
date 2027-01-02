// The windows of test people in a workspace's cloud browser (src/browser-windows.ts, src/browser-shim.ts), over a fake
// browser that keeps its pages by browser context: each person's pages and logins stay in their own, and a script sees the
// window it works in and no other.
import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';
import { z } from 'zod';
import type { BrowserChannel } from '../src/browser-cdp.js';
import { CloudServiceCookies, browserPages } from '../src/browser-session.js';
import { CdpBrowserShim, type CdpEvent } from '../src/browser-shim.js';
import { PeopleWindows } from '../src/browser-windows.js';

const SIGN_INS = 'https://test.gitspace.sh/pretend/workspace';
const Cookies = z.object({ browserContextId: z.string().optional(), cookies: z.array(z.object({ name: z.string(), value: z.string(), url: z.string() })) });

/** A browser whose own context is `own`, with a page in it, and the cookies set in each context. */
function fakeBrowser() {
  const targets = [{ targetId: 'first', type: 'page', url: 'about:blank', title: '', browserContextId: 'own' }];
  const listeners = new Set<Parameters<BrowserChannel['subscribe']>[0]>(), cookies: z.infer<typeof Cookies>[] = [];
  let contexts = 0, sessions = 0;
  const channel: BrowserChannel = {
    async send(method, params = {}) {
      if (method === 'Target.getTargets') return { targetInfos: targets.map((target) => ({ ...target })) };
      if (method === 'Target.createBrowserContext') return { browserContextId: `context-${++contexts}` };
      if (method === 'Target.attachToTarget') return { sessionId: `session-${++sessions}` };
      if (method === 'Storage.setCookies') cookies.push(Cookies.parse(params));
      if (method === 'Target.createTarget') {
        const target = { targetId: `page-${targets.length}`, type: 'page', url: String(params.url), title: '', browserContextId: typeof params.browserContextId === 'string' ? params.browserContextId : 'own' };
        targets.push(target);
        for (const listener of listeners) listener({ method: 'Target.targetCreated', params: { targetInfo: target } });
        return { targetId: target.targetId };
      }
      return {};
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async close() {},
  };
  return { channel, targets, cookies };
}
const attached = (events: CdpEvent[]) => events.flatMap(({ method, params }) => method === 'Target.attachedToTarget' ? [z.object({ targetId: z.string() }).parse(params?.targetInfo).targetId] : []);

test('a script sees and opens pages in its person\'s window, one without a person none of theirs', async () => {
  const browser = fakeBrowser(), windows = new PeopleWindows(browser.channel, SIGN_INS);
  const shim = await CdpBrowserShim.open(browser.channel);
  const script = async (person?: string) => {
    const events: CdpEvent[] = [], client = shim.client((event) => events.push(event), { window: await windows.view(person) });
    await client.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    return { events, client };
  };
  const [maya, theo, nobody] = [await script('maya'), await script('theo'), await script()];
  await maya.client.send('Target.createTarget', { url: 'https://shop.example/maya' });
  await theo.client.send('Target.createTarget', { url: 'https://shop.example/theo' });
  await nobody.client.send('Target.createTarget', { url: 'https://shop.example/' });
  expect([maya, theo, nobody].map(({ events }) => attached(events))).toEqual([['page-1'], ['page-2'], ['first', 'page-3']]);
  await expect(theo.client.send('Target.attachToTarget', { targetId: 'page-1' })).rejects.toThrow('No target page-1');
  // Another script for Maya goes on in her window, and the Browser tab shows them all, with whose each is.
  expect(attached((await script('maya')).events)).toEqual(['page-1']);
  expect((await browserPages(shim)).map(({ targetId, context }) => [targetId, windows.personIn(context)])).toEqual([['first', undefined], ['page-1', 'maya'], ['page-2', 'theo'], ['page-3', undefined]]);
  // The pretend sign-ins know each window by its cookie.
  expect(browser.cookies.map(({ browserContextId, cookies: [cookie] }) => [browserContextId, cookie?.value, cookie?.url])).toEqual([['context-1', 'maya', SIGN_INS], ['context-2', 'theo', SIGN_INS]]);
});

test('a page a script made in a context of its own is its to see, whatever window it works in', async () => {
  const browser = fakeBrowser(), windows = new PeopleWindows(browser.channel, SIGN_INS), shim = await CdpBrowserShim.open(browser.channel);
  const events: CdpEvent[] = [], client = shim.client((event) => events.push(event), { window: await windows.view('maya') });
  await client.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const { browserContextId } = z.object({ browserContextId: z.string() }).parse(await client.send('Target.createBrowserContext'));
  await client.send('Target.createTarget', { url: 'https://shop.example/', browserContextId });
  expect(attached(events)).toEqual(['page-1']);
  expect(browser.targets[1]?.browserContextId).toBe(browserContextId);
});

test('each window gets its own session for a workspace\'s service', async () => {
  const hostname = `shop--workspace--${env.TENANT_ID}-srv.gssh.dev`;
  await env.HOSTED_ROUTES.getByName(hostname).lease(env.ACCOUNT_ID, 'project', { hostname, workspaceId: 'workspace', serviceName: 'shop', source: 'declared', machineId: 'desktop', ingress: 'http://127.0.0.1:3000', portName: 'http', port: 3000, generation: 1, leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(), health: 'healthy', updatedAt: new Date().toISOString() }, 'desktop');
  const browser = fakeBrowser(), windows = new PeopleWindows(browser.channel, SIGN_INS);
  const cookies = new CloudServiceCookies(env, browser.channel, { projectId: 'project', workspaceId: 'workspace' }, async () => []);
  const shim = await CdpBrowserShim.open(browser.channel, { navigating: (url, context) => cookies.navigating(url, windows.personIn(context) === undefined ? undefined : context) });
  const url = `https://${hostname}/`, maya = shim.client(() => {}, { window: await windows.view('maya') });
  await maya.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  await shim.client(() => {}).send('Target.createTarget', { url });
  await maya.send('Target.createTarget', { url });
  const { sessionId } = z.object({ sessionId: z.string() }).parse(await maya.send('Target.attachToTarget', { targetId: 'page-2' }));
  await maya.send('Page.navigate', { url: `${url}orders` }, sessionId);
  expect(browser.cookies.filter(({ cookies: [cookie] }) => cookie?.url === url).map(({ browserContextId }) => browserContextId)).toEqual([undefined, 'context-1']);
});
