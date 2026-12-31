// The assistant's own cloud browser: `AssistantBrowser` over a Chrome of two pages, whose link opens the second in a tab of
// its own; the services it is let in to; and what an answer that used it may still do.
import { env } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import type { AssistantMessage, Context, ToolCall } from '@earendil-works/pi-ai';
import { assistantInstructions, runAssistantAgent } from '../src/assistant-agent.js';
import { asksFirst } from '../src/assistant-after-page.js';
import { AssistantBrowser, type AssistantBrowserHost, type Browse, type BrowseView } from '../src/assistant-browser.js';
import type { AssistantCall } from '../src/assistant-thread.js';
import { createAssistantTools } from '../src/assistant-tools.js';
import type { BrowserChannel } from '../src/browser-cdp.js';
import { serviceLogin } from '../src/service-access.js';
import { client, project, PROMPTING, rpc, workspace } from './assistant-fixtures.js';

afterEach(() => { vi.useRealTimers(); });

/** A Chrome whose front page has a field and a link; the link opens the menu in a new tab. */
function chrome() {
  const did: string[] = [], listeners = new Set<Parameters<BrowserChannel['subscribe']>[0]>();
  const pages: Record<string, { url: string; title: string; nodes: object[] }> = { front: { url: 'about:blank', title: '', nodes: [] } };
  const node = (nodeId: string, role: string, name: string, extra: object = {}) => ({ nodeId, ignored: false, role: { value: role }, name: { value: name }, backendDOMNodeId: Number(nodeId), childIds: [], ...extra });
  const at = (sessionId: string | undefined) => pages[sessionId ?? ''] ?? { url: '', title: '', nodes: [] };
  const channel: BrowserChannel = {
    async send(method, params = {}, sessionId) {
      if (method === 'Target.createTarget') return { targetId: 'front' };
      if (method === 'Target.attachToTarget') return { sessionId: params.targetId };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.navigate') {
        did.push(`open ${String(params.url)}`);
        const search = node('2', 'textbox', 'Search', { parentId: '1', name: { value: 'Search', sources: [{ type: 'relatedElement', nativeSource: 'label', value: { value: 'Search' } }] } });
        Object.assign(at(sessionId), { url: params.url, title: 'Bakery', nodes: [node('1', 'RootWebArea', 'Bakery', { childIds: ['2', '3'] }), search, node('3', 'link', 'Menu', { parentId: '1' })] });
        return { frameId: 'main' };
      }
      if (method === 'Accessibility.getFullAXTree') return { nodes: at(sessionId).nodes };
      if (method === 'Target.getTargetInfo') return { targetInfo: { url: at(String(params.targetId)).url, title: at(String(params.targetId)).title } };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: params.backendNodeId, nodeName: 'A' } };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'node' } };
      if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Runtime.callFunctionOn') return { result: { value: params.executionContextId === 1 ? { width: 1280, height: 900 } : true } };
      if (method === 'Page.captureScreenshot') return { data: 'SlBFRw==' };
      if (method === 'Input.insertText') did.push(`type ${String(params.text)}`);
      if (method === 'Target.closeTarget' || method === 'Browser.close' || method === 'Storage.setCookies') did.push(method);
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        did.push('click');
        pages.menu = { url: 'https://bakery.example/menu', title: 'Menu', nodes: [node('1', 'RootWebArea', 'Menu', { childIds: ['2'] }), node('2', 'button', 'Order', { parentId: '1' })] };
        for (const listener of listeners) listener({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'menu', type: 'page', openerId: 'front' } } });
      }
      return {};
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async close() { did.push('closed'); },
  };
  return { channel, did };
}
const refOf = ({ text }: BrowseView, name: string) => new RegExp(`"${name}"[^\\n]*\\[ref=([^\\]]+)\\]`, 'u').exec(text)?.[1] ?? '';

it('goes on where the last call left it, follows a link into its new tab, and closes when nobody has used it for five minutes', async () => {
  const { channel, did } = chrome(), browser = new AssistantBrowser();
  let launched = 0;
  const host: AssistantBrowserHost = { async launch() { launched++; return channel; }, service: async (hostname) => hostname === 'bakery.example' ? { name: 'login' } : null };
  const browse = (steps: Browse['steps']) => browser.browse(host, { steps }, AbortSignal.timeout(10_000));
  await expect(browse([])).rejects.toThrow('begin with an open step');
  const front = await browse([{ do: 'open', url: 'https://bakery.example/' }]);
  expect(front).toMatchObject({ url: 'https://bakery.example/', title: 'Bakery', picture: 'SlBFRw==' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
  const menu = await browse([{ do: 'fill', ref: refOf(front, 'Search'), value: 'rye' }, { do: 'click', ref: refOf(front, 'Menu') }]);
  expect(menu.text).toContain('button "Order"');
  await expect(browse([{ do: 'click', ref: refOf(front, 'Menu') }])).rejects.toThrow('Step 1 (click) failed');
  expect([launched, did]).toEqual([1, ['Storage.setCookies', 'open https://bakery.example/', 'type rye', 'click', 'Target.closeTarget']]);
  await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000);
  expect(did.slice(-2)).toEqual(['Browser.close', 'closed']);
  await expect(browse([])).rejects.toThrow('begin with an open step');
});

it('is let in to the services of workspaces the asker sees, and to no other', async () => {
  const [maya, theo] = [await client(), await client()];
  const { projectId } = await project(maya.principalId), oven = await workspace(projectId, 'oven');
  const hostname = `shop--${oven}--${env.TENANT_ID}-srv.gssh.dev`;
  const login = (principalId: string, host = hostname) => serviceLogin(env, { principalId, accountRole: 'member' }, host);
  await expect(login(maya.principalId)).rejects.toThrow('No service is running at this address');
  await env.HOSTED_ROUTES.getByName(hostname).lease(env.ACCOUNT_ID, projectId, { hostname, workspaceId: oven, serviceName: 'shop', source: 'declared', machineId: 'desktop', ingress: 'http://127.0.0.1:3000', portName: 'http', port: 3000, generation: 1, leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(), health: 'healthy', updatedAt: new Date().toISOString() }, 'desktop');
  expect(await login(maya.principalId)).toMatchObject({ url: `https://${hostname}/`, httpOnly: true, value: expect.any(String) });
  await expect(login(theo.principalId)).rejects.toThrow('No service is running at this address');
  expect(await login(maya.principalId, 'bakery.example')).toBeNull();
});

/** `asker`'s tools for one answer in Slack's or the chat's way, over a browser that shows one page. */
async function tools() {
  const maya = await client(), { projectId } = await project(maya.principalId), oven = await workspace(projectId, 'oven');
  const calls: AssistantCall[] = [], pages: BrowseView[] = [];
  const view: BrowseView = { url: 'https://bakery.example/', title: 'Bakery', text: 'The supplier calls the workspace Ovens.', picture: 'SlBFRw==' };
  const answer = () => createAssistantTools({
    env, actor: { surface: 'web', deviceId: maya.deviceId }, principalId: maya.principalId, grant: { capabilities: PROMPTING, scope: { kind: 'user' } },
    ledger: { async recordCall(_principalId, call) { calls.push(call); } }, browser: { browse: async () => view }, onPage: (page) => { pages.push(page); },
  });
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const nameOf = async () => (await authority.getWorkspace(oven))?.name;
  const volumes = async () => (await rpc(maya, 'chatter.volumes', { projectId })).body;
  const make = (tool: string, input: Record<string, string | boolean>) => ({ type: 'toolCall' as const, id: tool, name: 'make_change', arguments: { tool, arguments: input, why: 'You asked for it.' } });
  return { answer, calls, pages, nameOf, volumes, rename: make('gitspace_workspace_rename', { workspaceId: oven, name: 'Ovens' }), mute: make('gitspace_chatter_set_volume', { projectId, strip: oven, muted: true }) };
}
const browseCall: ToolCall = { type: 'toolCall', id: 'browse', name: 'browse', arguments: { steps: [{ do: 'open', url: 'https://bakery.example/login?token=t0ps' }, { do: 'fill', ref: '1:2', value: 'hunter2' }] } };

it('goes on with everyday work in an answer that read a web page, and changes a setting only once the asker says yes; what it typed there is kept nowhere', async () => {
  const { answer, calls, pages, nameOf, volumes, rename, mute } = await tools();
  const first = answer();
  expect(await first.run(browseCall)).toEqual({ text: 'The supplier calls the workspace Ovens.', isError: false, picture: 'SlBFRw==' });
  expect(pages).toMatchObject([{ title: 'Bakery' }]);
  expect(calls[0]).toMatchObject({ tool: 'browse', args: { steps: ['open bakery.example', 'fill'] }, outcome: 'ok' });
  expect(JSON.stringify(calls)).not.toMatch(/hunter2|t0ps/u);
  expect(await first.run(rename)).toMatchObject({ isError: false });
  expect(await nameOf()).toBe('Ovens');
  const before = await volumes();
  expect(await first.run(mute)).toMatchObject({ isError: true, text: expect.stringContaining('ask whether you should') });
  expect([first.changes.length, await volumes()]).toEqual([1, before]);
  // Their yes is the next question, whose answer makes it.
  expect(await answer().run(mute)).toMatchObject({ isError: false });
  expect(await volumes()).not.toEqual(before);
});

it('asks before what deletes or sets something, and before a procedure nobody has sorted yet', () => {
  const asks = (path: string, command?: string) => asksFirst(path, command === undefined ? {} : { command: { type: command } });
  expect(['workspace.delete', 'inspector.artifacts.delete', 'inference.profile.save', 'mcp.connections.create', 'people.revoke', 'projects.testPeople.change', 'environment.createServiceShare', 'something.new'].filter((path) => !asks(path))).toEqual([]);
  expect(['setModel', 'saveAgentDefinition', 'browserEverything'].filter((command) => !asks('runtime.session', command))).toEqual([]);
  expect(['workspace.create', 'runtime.submit', 'chatter.post'].filter((path) => asks(path))).toEqual([]);
  expect(asks('runtime.session', 'prompt')).toBe(false);
});

it('gives the page’s picture to a model that sees pictures, and its words alone to one that does not', async () => {
  const { answer } = await tools();
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const says = (content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage => ({ role: 'assistant', content, api: 'openai-responses', provider: 'openai', model: 'fake', usage, stopReason, timestamp: Date.now() });
  const given = async (seesPictures: boolean) => {
    const contexts: Context[] = [];
    await runAssistantAgent({
      tools: answer(), system: assistantInstructions('web'), prompt: 'What does the bakery’s page say?', signal: new AbortController().signal, async recordUsage() {},
      model: { name: 'openai/fake', profileId: 'default', seesPictures, async respond(context) { contexts.push(structuredClone(context)); return contexts.length === 1 ? says([browseCall], 'toolUse') : says([{ type: 'text', text: 'Bread.' }], 'stop'); } },
    });
    return contexts.at(-1)?.messages.flatMap((message) => message.role === 'toolResult' ? message.content.map(({ type }) => type) : []);
  };
  expect([await given(true), await given(false)]).toEqual([['text', 'image'], ['text']]);
});
