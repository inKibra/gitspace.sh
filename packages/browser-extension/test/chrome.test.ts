import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import type { Element } from 'happy-dom';
import { browserBase64, type RuntimeBrowserArguments } from '@gitspace/protocol-runtime';
import { command, installed, settle } from './installed.js';

afterEach(() => { setSystemTime(); });

describe('group reports', () => {
  it('count the scripts running on the group, again when one starts and when it ends', async () => {
    const chrome = await installed();
    const attemptId = await chrome.begin();
    await chrome.advance(300);
    expect(chrome.sent.flatMap(message => 'group' in message ? [message.group] : []).at(-1)).toMatchObject({ groupId: chrome.grant.body.groupId, running: 1, tabs: [{ targetId: 'target-1' }, { targetId: 'target-2' }, { targetId: 'target-3' }] });
    await chrome.execute({ operation: 'release', attemptId });
    await chrome.advance(300);
    expect(chrome.sent.flatMap(message => 'group' in message ? [message.group] : []).at(-1)).toMatchObject({ groupId: chrome.grant.body.groupId, running: 0 });
  });
});

describe('a script that finished', () => {
  it('tells the relay its tabs’ channel went, so single steps there attach the tab again', async () => {
    const chrome = await installed();
    const attemptId = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId, grant: chrome.grant, targetId: 'target-1' });
    chrome.sent.length = 0;
    await chrome.execute({ operation: 'release', attemptId });
    expect(chrome.sent.filter(message => 'fenced' in message)).toEqual([{ targetId: 'target-1', fenced: true }]);
  });
});

describe('a tab preview', () => {
  it('is a small JPEG of a group tab the agent is using, once per signed request', async () => {
    const chrome = await installed();
    const attemptId = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId, grant: chrome.grant, targetId: 'target-1' });
    expect(await chrome.preview('target-1')).toEqual({ image: 'JPEG', reason: null });
    expect(chrome.commands.find(({ method }) => method === 'Page.captureScreenshot')?.params).toEqual({ format: 'jpeg', quality: 50, captureBeyondViewport: false, clip: { x: 0, y: 0, width: 1200, height: 800, scale: 0.4 } });
    await expect(chrome.execute({ operation: 'preview', groupId: chrome.grant.body.groupId, targetId: 'target-1' })).rejects.toThrow('Signed tab preview required');
  });

  it('is none for a tab the agent is not using, and never attaches the debugger for it', async () => {
    const chrome = await installed();
    const attemptId = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId, grant: chrome.grant, targetId: 'target-1' });
    expect(await chrome.preview('target-2')).toEqual({ image: null, reason: 'Preview appears while the agent uses this tab' });
    expect(chrome.attached).toEqual(['target-1']);
    expect(chrome.commands.filter(({ targetId }) => targetId === 'target-2')).toEqual([]);
  });

  it('needs a signed preview of that tab', async () => {
    const chrome = await installed();
    const attemptId = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId, grant: chrome.grant, targetId: 'target-1' });
    await chrome.authorize({ type: 'manage', action: 'preview', groupId: chrome.grant.body.groupId, targetId: 'target-2' }, 'browser_control');
    await expect(chrome.execute({ operation: 'preview', groupId: chrome.grant.body.groupId, targetId: 'target-1' })).rejects.toThrow('Signed tab preview required');
    expect(chrome.commands.some(({ method }) => method === 'Page.captureScreenshot')).toBe(false);
  });
});

describe('turning GitSpace off and on in this Chrome', () => {
  it('off ends every script, lets the tabs go and stays disconnected; on connects again', async () => {
    const chrome = await installed();
    const attemptId = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId, grant: chrome.grant, targetId: 'target-1' });
    const opened = chrome.sockets.length;
    const off = await chrome.popup({ setEnabled: { enabled: false } });
    expect(off).toMatchObject({ enabled: false, reenableAt: null, connection: 'off', log: [expect.objectContaining({ attemptId, endReason: 'stopped' })] });
    expect(chrome.detached).toEqual(['target-1']);
    expect(chrome.local.get('enabled')).toBe(false);
    await expect(chrome.execute(command(attemptId, 'target-1', 'Runtime.evaluate', { expression: '1' }))).rejects.toThrow('You stopped this script');
    await chrome.alarm('relay-reconnect');
    await chrome.advance(5000);
    expect(chrome.sockets.length).toBe(opened);

    expect(await chrome.popup({ setEnabled: { enabled: true } })).toMatchObject({ enabled: true, connection: 'connecting' });
    await chrome.waitFor(() => chrome.sockets.length === opened + 1);
    expect(chrome.local.has('enabled')).toBe(false);
  });

  it('off for an hour turns itself back on by alarm', async () => {
    const chrome = await installed();
    const before = Date.now();
    const off = await chrome.popup({ setEnabled: { enabled: false, minutes: 60 } });
    const reenableAt = Number(off.reenableAt);
    expect(reenableAt).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(chrome.alarms.get('relay-enable')).toEqual({ when: reenableAt });
    const opened = chrome.sockets.length;
    await chrome.alarm('relay-enable');
    await chrome.waitFor(() => chrome.sockets.length === opened + 1);
    expect(await chrome.popup({ popupState: true })).toMatchObject({ enabled: true, reenableAt: null });
  });

  it('stays off when Chrome starts the extension again', async () => {
    const chrome = await installed({ local: { enabled: false, reenableAt: null }, live: true });
    await chrome.advance(5000);
    expect(chrome.sockets).toEqual([]);
    expect(chrome.toolbar.at(-1)?.title).toBe('GitSpace is off in this Chrome');
  });

  it('refuses a time off with on, or out of range', async () => {
    const chrome = await installed();
    expect(await chrome.popup({ setEnabled: { enabled: true, minutes: 60 } })).toEqual({ error: 'Invalid time off' });
    expect(await chrome.popup({ setEnabled: { enabled: false, minutes: 0 } })).toEqual({ error: 'Invalid time off' });
    expect(chrome.local.has('enabled')).toBe(false);
  });
});

describe('the toolbar icon', () => {
  it('shows connecting as needing you, on, the workspaces an agent acts on with their count, and off', async () => {
    const chrome = await installed({ live: true });
    expect(chrome.toolbar.at(-1)).toMatchObject({ title: 'GitSpace is connecting to account.gitspace.test', badge: '!' });
    const attention = chrome.toolbar.at(-1)?.icon;
    await chrome.relay();
    expect(chrome.toolbar.at(-1)).toMatchObject({ title: 'GitSpace is on · account.gitspace.test', badge: '' });
    const idle = chrome.toolbar.at(-1)?.icon;
    const first = await chrome.begin();
    await chrome.begin();
    // Two scripts on one workspace group: one workspace acting.
    expect(chrome.toolbar.at(-1)).toMatchObject({ title: 'GitSpace is running 2 scripts in this Chrome', badge: '1' });
    const working = chrome.toolbar.at(-1)?.icon;
    await chrome.execute({ operation: 'release', attemptId: first });
    expect(chrome.toolbar.at(-1)).toMatchObject({ title: 'GitSpace is running 1 script in this Chrome', badge: '1' });
    await chrome.popup({ setEnabled: { enabled: false } });
    expect(chrome.toolbar.at(-1)).toMatchObject({ title: 'GitSpace is off in this Chrome', badge: '' });
    const off = chrome.toolbar.at(-1)?.icon;
    // One image per state, at both toolbar sizes.
    for (const icon of [attention, idle, working, off]) expect(Object.keys(icon ?? {})).toEqual(['16', '32']);
    expect(new Set([attention, idle, working, off].map(icon => JSON.stringify(icon?.[16]?.colors))).size).toBe(4);
  });

  it('asks for an update when the account refuses this extension', async () => {
    const chrome = await installed({ live: true });
    await chrome.relay(1);
    expect(chrome.toolbar.at(-1)).toMatchObject({ title: 'GitSpace needs an update in this Chrome', badge: '!' });
  });
});

describe('the in-page overlay on a tab the agent uses', () => {
  it('shows the group running a script, draws the cursor before each mouse event, and leaves when the script ends', async () => {
    const chrome = await installed();
    const attemptId = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId, grant: chrome.grant, targetId: 'target-1' });
    // The overlay draws after the tab is open, without holding up the script.
    await settle();
    expect(chrome.overlays('target-1')).toEqual([{ show: { mode: 'run', workspace: 'Checkout', agent: 'main', doing: 'Running a script', capture: 'none', recording: null, comments: false, everything: null }, pointers: [], report: false, place: null }]);
    let cursor: unknown;
    chrome.answer(({ method }) => { if (method === 'Input.dispatchMouseEvent') cursor = chrome.overlays('target-1').at(-1)?.cursor; return undefined; });
    await chrome.execute(command(attemptId, 'target-1', 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 40, y: 60, button: 'left', clickCount: 1 }));
    expect(cursor).toEqual({ x: 40, y: 60, type: 'mousePressed' });
    await chrome.execute({ operation: 'release', attemptId });
    await settle();
    expect(chrome.page(1).window.document.querySelector('[data-gitspace-overlay]')).toBeNull();
    expect(chrome.detached).toEqual(['target-1']);
  });

  it('hides from a script’s own screenshot', async () => {
    const chrome = await installed();
    const attemptId = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId, grant: chrome.grant, targetId: 'target-1' });
    await settle();
    const host = () => chrome.page(1).window.document.querySelector('[data-gitspace-overlay]');
    let shot: string | undefined;
    chrome.answer(({ method }) => { if (method === 'Page.captureScreenshot') shot = host()?.getAttribute('style') ?? ''; return undefined; });
    await chrome.execute(command(attemptId, 'target-1', 'Page.captureScreenshot', { format: 'png' }));
    await settle();
    expect(shot).toContain('visibility: hidden');
    expect(host()?.getAttribute('style')).toContain('visibility: visible');
  });

  it('Stop on its toolbar ends that group’s scripts; only the extension’s own world of the tab’s main frame is heard, and the script never sees that world', async () => {
    const chrome = await installed();
    const attemptId = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId, grant: chrome.grant, targetId: 'target-1' });
    await settle();
    // Chrome tells the tab's session of the extension's world in the page as of any other.
    chrome.sent.length = 0;
    await chrome.pageEvent('target-1', 'Runtime.executionContextCreated', { context: { id: 9, origin: 'chrome-extension://extension', name: 'GitSpace Browser Relay', auxData: { type: 'isolated' } } });
    await chrome.pageEvent('target-1', 'Runtime.executionContextCreated', { context: { id: 10, origin: 'https://app.example', name: '', auxData: { type: 'default' } } });
    expect(chrome.sent.flatMap(message => 'params' in message ? [JSON.stringify(message.params)] : [])).toEqual([JSON.stringify({ context: { id: 10, origin: 'https://app.example', name: '', auxData: { type: 'default' } } })]);
    // Another frame of the page is not the toolbar's.
    await chrome.fromPage(1, 'stop', 3);
    await chrome.execute(command(attemptId, 'target-1', 'Runtime.evaluate', { expression: '1' }));
    const stop = [...chrome.page(1).roots[0]?.querySelectorAll('button') ?? []].find(button => button.textContent === 'Stop');
    if (!stop) throw new Error('No Stop');
    stop.click();
    await settle();
    await expect(chrome.execute(command(attemptId, 'target-1', 'Runtime.evaluate', { expression: '2' }))).rejects.toThrow('You stopped this script');
    expect(chrome.detached).toEqual(['target-1']);
  });

  it('keeps where you put its toolbar and whether you hid it for the tab: the next page there draws it so, with Stop one click away while hidden, and so does a worker started again', async () => {
    const chrome = await installed();
    const attemptId = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId, grant: chrome.grant, targetId: 'target-1' });
    await settle();
    const part = (tabId: number, title: string) => [...chrome.page(tabId).roots[0]?.querySelectorAll(`[title="${title}"]`) ?? []].find(element => element instanceof chrome.page(tabId).window.HTMLElement);
    // Drawn: neither it nor anything holding it is display: none.
    const shown = (tabId: number, title: string) => {
      for (let element: Element | null | undefined = part(tabId, title); element; element = element.parentElement) if (element instanceof chrome.page(tabId).window.HTMLElement && element.style.display === 'none') return false;
      return part(tabId, title) !== undefined;
    };
    const hide = part(1, 'Hide the GitSpace toolbar');
    if (!(hide instanceof chrome.page(1).window.HTMLElement)) throw new Error('No Hide');
    hide.click();
    await settle();
    // Another page in the tab: a new document, which the extension draws on as you left it.
    await chrome.navigate(1, 'https://app.example/cart');
    expect(chrome.overlays('target-1').at(-1)).toMatchObject({ show: { mode: 'run' }, place: { at: null, hidden: true } });
    expect([shown(1, 'Hide the GitSpace toolbar'), shown(1, 'Show the GitSpace toolbar')]).toEqual([false, true]);
    // What the page world says is a place, or nothing is kept.
    expect(await (await chrome.fromPage(1, 'place {"at":{"x":2,"y":0},"hidden":false}')).reply).toEqual({ error: 'The toolbar said no place' });
    // Chrome stops the worker; the one it starts keeps the place too.
    await chrome.restart();
    const again = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId: again, grant: chrome.grant, targetId: 'target-1' });
    await settle();
    expect(chrome.overlays('target-1').at(-1)).toMatchObject({ place: { at: null, hidden: true } });
    const stop = part(1, 'Show the GitSpace toolbar')?.querySelector('button');
    if (!stop) throw new Error('No Stop on the pill');
    expect(stop.textContent).toBe('Stop');
    stop.click();
    await settle();
    await expect(chrome.execute(command(again, 'target-1', 'Runtime.evaluate', { expression: '1' }))).rejects.toThrow('You stopped this script');
  });
});

describe('the popup', () => {
  it('shows the workspace group of this tab, which the tab can leave, and brings a group’s first tab to the front', async () => {
    const chrome = await installed();
    const state = await chrome.popup({ popupState: true });
    expect(state).toMatchObject({ account: 'account.gitspace.test', activeTab: { tabId: 1, groupId: chrome.grant.body.groupId, name: 'Checkout', color: '#1a73e8' } });
    await chrome.popup({ ungroupTab: 1 });
    expect(chrome.ungrouped).toEqual([1]);
    await chrome.popup({ focusGroup: chrome.grant.body.groupId });
    expect(chrome.focused).toEqual([{ tabId: 1, windowId: 1 }]);
  });

  it('never removes a tab outside every workspace group', async () => {
    const chrome = await installed();
    chrome.tabs.set(9, { id: 9, groupId: -1, url: 'https://elsewhere.example/', index: 9, windowId: 1 });
    expect(await chrome.popup({ ungroupTab: 9 })).toEqual({ error: 'This tab is not in a workspace group' });
    expect(chrome.ungrouped).toEqual([]);
  });

  it('names this Chrome, when you paired it, the projects that approved it and each group’s project as the account says', async () => {
    const chrome = await installed({ live: true });
    await chrome.relay();
    // The hello says this extension takes the account's notices about this Chrome, and this Chrome's OS.
    expect(chrome.sent.find(message => message.hello)).toMatchObject({ chromeInfo: true, extension: '5.7.0', platform: 'Windows' });
    await chrome.fromRelay({ operation: 'chromeInfo', name: 'Studio desktop', pairedAt: '2026-10-23T12:00:00.000Z', projects: ['GitSpace', 'ToneTempo'], groups: [{ groupId: chrome.grant.body.groupId, project: 'GitSpace' }] });
    expect(await chrome.popup({ popupState: true })).toMatchObject({ chrome: 'Studio desktop', pairedAt: '2026-10-23T12:00:00.000Z', projects: ['GitSpace', 'ToneTempo'], groups: [{ groupId: chrome.grant.body.groupId, project: 'GitSpace' }] });
    // A notice gets no answer.
    expect(chrome.sent.some(message => 'error' in message || 'result' in message)).toBe(false);
    const popup = await chrome.openPopup();
    expect(popup.document.body.textContent).toContain('account.gitspace.test · Studio desktop');
    expect(popup.document.body.textContent).toContain('Connected · approved in GitSpace and ToneTempo');
    expect(popup.document.body.textContent).toContain('Checkout · GitSpace');
    [...popup.document.querySelectorAll('button')].find(button => button.textContent === 'Identity & pairing')?.click();
    await popup.rendered();
    expect(popup.document.body.textContent).toContain('Paired Oct 23');
    await popup.close();
  });

  it('pairs with the short code GitSpace shows: the account answers its details once, and the new key proves itself with them', async () => {
    const chrome = await installed({ live: true });
    await chrome.popup({ resetIdentity: true });
    const root = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const pairingId = crypto.randomUUID(), trust = { algorithm: 'Ed25519', accountId: 'account', publicKey: browserBase64(new Uint8Array(await crypto.subtle.exportKey('raw', root.publicKey))) };
    chrome.pairingCodes.set('k7p-2qx', { code: 'long-secret', pairingId, generation: 1, trust, endpoint: 'wss://account.gitspace.test/api/browser-relay/extension', expiresAt: new Date(Date.now() + 600_000).toISOString() });
    expect(await chrome.popup({ pairCode: ' k7p-2qx ' })).toEqual({ ok: true });
    expect(chrome.requests.filter(request => request.pathname === '/api/browser-relay/pairing-code').map(request => JSON.parse(new TextDecoder().decode(request.body)))).toEqual([{ code: 'k7p-2qx' }]);
    expect(chrome.stored.get('identity')).toMatchObject({ pairingId, generation: 1, trust });
    await chrome.relay();
    expect(chrome.sent.find(message => message.pairing === 'client')).toMatchObject({ pairingId, code: 'long-secret' });
    expect(chrome.sent.find(message => message.hello)).toMatchObject({ platform: 'Windows', siteLevels: true });
  });

  it('a code the account refuses changes nothing, and a Chrome paired already spends no code', async () => {
    const paired = await installed();
    expect(await paired.popup({ pairCode: 'K7P2QX' })).toEqual({ error: 'This Chrome is paired already. Reset identity first, then pair it again.' });
    expect(paired.requests.some(request => request.pathname === '/api/browser-relay/pairing-code')).toBe(false);
    const chrome = await installed({ live: true });
    await chrome.popup({ resetIdentity: true });
    const opened = chrome.sockets.length;
    expect(await chrome.popup({ pairCode: 'WRONG2' })).toEqual({ error: 'That code is wrong, used or expired.' });
    expect(chrome.stored.has('identity')).toBe(false);
    expect(chrome.sockets.length).toBe(opened);
  });

  it('takes the pairing `gitspace browser install` left in its folder once, then opens GitSpace where you confirm it', async () => {
    const chrome = await installed({ live: true });
    await chrome.popup({ resetIdentity: true });
    const root = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const pairingId = crypto.randomUUID(), trust = { algorithm: 'Ed25519', accountId: 'account', publicKey: browserBase64(new Uint8Array(await crypto.subtle.exportKey('raw', root.publicKey))) };
    chrome.pairingCodes.set('K7P2QX', { code: 'long-secret', pairingId, generation: 1, trust, endpoint: 'wss://account.gitspace.test/api/browser-relay/extension', expiresAt: new Date(Date.now() + 600_000).toISOString() });
    chrome.folder.set('pairing.json', JSON.stringify({ code: 'K7P2QX' }));
    await chrome.restart();
    for (let turn = 0; turn < 20 && !chrome.opened.length; turn++) await settle();
    expect(chrome.opened).toEqual([`https://account.gitspace.test/plugins?tab=browsers&resume=${pairingId}`]);
    expect(chrome.stored.get('identity')).toMatchObject({ pairingId, generation: 1, trust });
    await chrome.relay();
    expect(chrome.sent.find(message => message.pairing === 'client')).toMatchObject({ pairingId, code: 'long-secret' });
    // Started again, a paired Chrome leaves the folder's pairing alone.
    await chrome.restart();
    expect(chrome.requests.filter(request => request.pathname === '/api/browser-relay/pairing-code')).toHaveLength(1);
  });

  it('tries a folder pairing the account refuses once: a used or expired code counts as a wrong guess', async () => {
    const chrome = await installed({ live: true });
    await chrome.popup({ resetIdentity: true });
    chrome.folder.set('pairing.json', JSON.stringify({ code: 'WRONG2' }));
    await chrome.restart();
    await chrome.restart();
    expect(chrome.requests.filter(request => request.pathname === '/api/browser-relay/pairing-code')).toHaveLength(1);
    expect(chrome.stored.has('identity')).toBe(false);
    expect(chrome.opened).toEqual([]);
  });
});

describe('what the agent is doing', () => {
  it('names the element a step clicks or fills by the name the agent read, and never says what it types', async () => {
    const chrome = await installed();
    chrome.answer(({ method }) => method === 'Accessibility.getFullAXTree' ? { nodes: [{ nodeId: '1', backendDOMNodeId: 12, name: { type: 'computedString', value: 'Medium' } }, { nodeId: '2', backendDOMNodeId: 13, name: { type: 'computedString', value: 'Customer name:' } }] } : undefined);
    const step = async (args: RuntimeBrowserArguments) => {
      await chrome.authorize({ type: 'execute', args, grant: chrome.grant }, 'browser');
      await chrome.execute({ operation: 'open', grant: chrome.grant });
    };
    await step({ action: 'observe', source: 'relay', targetId: 'target-1', screenshot: false, offset: 0, limit: 400 });
    await chrome.execute({ operation: 'command', targetId: 'target-1', method: 'Accessibility.getFullAXTree', params: { depth: 32 } });
    await step({ action: 'act', source: 'relay', targetId: 'target-1', ref: '0:12', operation: 'click' });
    expect((await chrome.popup({ popupState: true })).groups).toMatchObject([{ acting: { agent: 'main', doing: 'Clicking “Medium”' } }]);
    await step({ action: 'act', source: 'relay', targetId: 'target-1', ref: '0:13', operation: 'fill', value: 'Ada Lovelace' });
    const state = await chrome.popup({ popupState: true });
    expect(state.groups).toMatchObject([{ acting: { agent: 'main', doing: 'Typing in “Customer name”' } }]);
    expect(JSON.stringify(state)).not.toContain('Ada Lovelace');
    expect(chrome.overlays('target-1').at(-1)).toMatchObject({ show: { mode: 'step', agent: 'main', doing: 'Typing in “Customer name”' } });
    // The toolbar counts the workspace while the step acts.
    expect(chrome.toolbar.at(-1)).toMatchObject({ badge: '1' });
  });

  it('names a script’s click by what is at its point, and says only that it types', async () => {
    const chrome = await installed();
    chrome.answer(({ method }) => method === 'DOM.getNodeForLocation' ? { backendNodeId: 40 } : method === 'Accessibility.getPartialAXTree' ? { nodes: [{ nodeId: 'text', backendDOMNodeId: 40, ignored: true, parentId: 'button' }, { nodeId: 'button', backendDOMNodeId: 41, name: { type: 'computedString', value: 'Submit order' } }] } : undefined);
    const attemptId = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId, grant: chrome.grant, targetId: 'target-1' });
    await chrome.execute(command(attemptId, 'target-1', 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 40, y: 60, button: 'left', clickCount: 1 }));
    expect((await chrome.popup({ popupState: true })).groups).toMatchObject([{ acting: { agent: 'main', doing: 'Clicking “Submit order”' } }]);
    await chrome.execute(command(attemptId, 'target-1', 'Input.insertText', { text: 'hunter2' }));
    const state = await chrome.popup({ popupState: true });
    expect(state.groups).toMatchObject([{ acting: { doing: 'Typing' } }]);
    expect(JSON.stringify(state)).not.toContain('hunter2');
  });

  it('stops showing a single step once the account says it ended: the tab’s toolbar goes idle at once, and the popup, the toolbar icon and the account count no agent', async () => {
    const chrome = await installed({ live: true });
    await chrome.relay(undefined, { groupActivity: true, comments: true });
    // The hello says this extension hears when a step ended.
    expect(chrome.sent.find(message => message.hello)).toMatchObject({ stepEnded: true });
    const reports = () => chrome.sent.flatMap(message => 'group' in message ? [message.group] : []);
    const attemptId = await chrome.authorize({ type: 'execute', args: { action: 'evaluate', source: 'relay', targetId: 'target-1', expression: 'document.title' }, grant: chrome.grant }, 'browser');
    await chrome.execute({ operation: 'open', grant: chrome.grant });
    await chrome.execute({ operation: 'command', targetId: 'target-1', method: 'Runtime.evaluate', params: { expression: 'document.title', returnByValue: true, awaitPromise: true } });
    await settle();
    expect(chrome.overlays('target-1').at(-1)).toMatchObject({ show: { mode: 'step', doing: 'Running a script' } });
    // Another attempt's end changes nothing.
    await chrome.fromRelay({ operation: 'stepEnded', attemptId: crypto.randomUUID() });
    expect((await chrome.popup({ popupState: true })).groups).toMatchObject([{ acting: { doing: 'Running a script' } }]);
    await chrome.fromRelay({ operation: 'stepEnded', attemptId });
    await settle();
    expect(chrome.overlays('target-1').at(-1)).toMatchObject({ show: { mode: 'idle', agent: null, doing: null } });
    expect((await chrome.popup({ popupState: true })).groups).toMatchObject([{ acting: null }]);
    expect(chrome.toolbar.at(-1)).toMatchObject({ badge: '' });
    await chrome.advance(300);
    expect(reports().at(-1)).toMatchObject({ agents: [] });
    // A notice gets no answer.
    expect(chrome.sent.some(message => 'error' in message || 'result' in message)).toBe(false);
  });

  it('stops showing a single step when its authority ends, if the account never says it ended', async () => {
    const chrome = await installed({ comments: true });
    await chrome.authorize({ type: 'execute', args: { action: 'observe', source: 'relay', targetId: 'target-1', screenshot: false, offset: 0, limit: 400 }, grant: chrome.grant }, 'browser');
    await chrome.execute({ operation: 'open', grant: chrome.grant });
    await settle();
    expect(chrome.overlays('target-1').at(-1)).toMatchObject({ show: { mode: 'step', doing: 'Reading the page' } });
    setSystemTime(new Date(Date.now() + 60_000));
    await chrome.advance(60_100);
    expect(chrome.overlays('target-1').at(-1)).toMatchObject({ show: { mode: 'idle', doing: null } });
    expect(chrome.toolbar.at(-1)).toMatchObject({ badge: '' });
  });

  it('says what still acts on the group once a script ends, not the script', async () => {
    const chrome = await installed();
    await chrome.authorize({ type: 'execute', args: { action: 'observe', source: 'relay', targetId: 'target-1', screenshot: false, offset: 0, limit: 400 }, grant: chrome.grant }, 'browser');
    await chrome.execute({ operation: 'open', grant: chrome.grant });
    const attemptId = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId, grant: chrome.grant, targetId: 'target-2' });
    expect((await chrome.popup({ popupState: true })).groups).toMatchObject([{ acting: { doing: 'Running a script' } }]);
    await chrome.execute({ operation: 'release', attemptId });
    await settle();
    expect((await chrome.popup({ popupState: true })).groups).toMatchObject([{ acting: { doing: 'Reading the page' } }]);
    expect(chrome.overlays('target-1').at(-1)).toMatchObject({ show: { mode: 'step', doing: 'Reading the page' } });
  });
});

describe('GitSpace’s Browser tab', () => {
  it('hears the group’s colour and each agent acting there, at most every few seconds, never what is typed; an account that does not take them hears neither', async () => {
    const older = await installed();
    await older.begin();
    await older.advance(300);
    expect(Object.keys(older.sent.flatMap(message => 'group' in message ? [message.group] : []).at(-1) ?? {}).sort()).toEqual(['groupId', 'running', 'tabs']);

    const chrome = await installed({ activity: true });
    const reports = () => chrome.sent.flatMap(message => 'group' in message ? [message.group] : []);
    const attemptId = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId, grant: chrome.grant, targetId: 'target-1' });
    await chrome.advance(300);
    expect(reports().at(-1)).toMatchObject({ color: 'blue', agents: [{ agent: 'main', tool: 'run', commands: 1, startedAt: expect.any(String), doing: 'Running a script' }] });
    const before = reports().length;
    await chrome.execute(command(attemptId, 'target-1', 'Runtime.evaluate', { expression: '1' }));
    await chrome.execute(command(attemptId, 'target-1', 'Input.insertText', { text: 'hunter2' }));
    await chrome.advance(3000);
    await chrome.advance(300);
    expect(reports()).toHaveLength(before + 1);
    expect(reports().at(-1)).toMatchObject({ agents: [{ tool: 'run', commands: 3, doing: 'Typing' }] });
    expect(JSON.stringify(reports())).not.toContain('hunter2');
    await chrome.execute({ operation: 'release', attemptId });
    await chrome.advance(300);
    expect(reports().at(-1)).toMatchObject({ running: 0, agents: [] });
  });

  it('hears a single step as its action, with the commands sent under it', async () => {
    const chrome = await installed({ activity: true });
    await chrome.authorize({ type: 'execute', args: { action: 'observe', source: 'relay', targetId: 'target-1', screenshot: false, offset: 0, limit: 400 }, grant: chrome.grant }, 'browser');
    await chrome.execute({ operation: 'open', grant: chrome.grant });
    await chrome.execute({ operation: 'command', targetId: 'target-1', method: 'Accessibility.getFullAXTree', params: { depth: 32 } });
    await chrome.advance(3000);
    await chrome.advance(300);
    expect(chrome.sent.flatMap(message => 'group' in message ? [message.group] : []).at(-1)).toMatchObject({ agents: [{ agent: 'main', tool: 'observe', commands: 1, doing: 'Reading the page' }] });
  });

  it('learns from the account’s ready that it takes them, and says in its hello that it takes Stop, Close tab and Focus', async () => {
    const chrome = await installed({ live: true });
    await chrome.relay(undefined, { groupActivity: true });
    expect(chrome.sent.find(message => message.hello)).toMatchObject({ controls: true });
    await chrome.begin();
    await chrome.advance(300);
    expect(chrome.sent.flatMap(message => 'group' in message ? [message.group] : []).at(-1)).toMatchObject({ color: 'blue', agents: [{ tool: 'run' }] });
  });

  it('Stop ends the group’s scripts as Stop in Chrome does, only when signed for that group', async () => {
    const chrome = await installed({ activity: true });
    const groupId = chrome.grant.body.groupId;
    const attemptId = await chrome.begin();
    await chrome.execute({ operation: 'open', attemptId, grant: chrome.grant, targetId: 'target-1' });
    await expect(chrome.execute({ operation: 'stopGroup', groupId })).rejects.toThrow('Signed stop required');
    await chrome.authorize({ type: 'manage', action: 'stop', groupId }, 'browser_control');
    expect(await chrome.execute({ operation: 'stopGroup', groupId })).toEqual({});
    expect(chrome.group.title).toBe('Checkout');
    expect(chrome.sent).toContainEqual({ targetId: 'target-1', fenced: true });
    await expect(chrome.execute(command(attemptId, 'target-1', 'Runtime.evaluate', { expression: '2' }))).rejects.toThrow('You stopped this script');
    expect((await chrome.popup({ popupState: true })).log).toEqual([expect.objectContaining({ attemptId, endReason: 'stopped' })]);
    await chrome.advance(300);
    expect(chrome.sent.flatMap(message => 'group' in message ? [message.group] : []).at(-1)).toMatchObject({ running: 0, agents: [] });
  });

  it('Close tab closes a tab of the workspace’s group signed for, and no tab outside it', async () => {
    const chrome = await installed();
    const groupId = chrome.grant.body.groupId;
    chrome.tabs.set(9, { id: 9, groupId: 8, url: 'https://elsewhere.example/', index: 9, windowId: 1 });
    await chrome.authorize({ type: 'manage', action: 'closeTab', groupId, targetId: 'target-9' }, 'browser_control');
    await expect(chrome.execute({ operation: 'closeTab', groupId, targetId: 'target-9' })).rejects.toThrow('This tab is not in the workspace’s group');
    await expect(chrome.execute({ operation: 'closeTab', groupId, targetId: 'target-2' })).rejects.toThrow('Signed tab close required');
    await chrome.authorize({ type: 'manage', action: 'closeTab', groupId, targetId: 'target-2' }, 'browser_control');
    expect(await chrome.execute({ operation: 'closeTab', groupId, targetId: 'target-2' })).toEqual({});
    expect(chrome.removed).toEqual([2]);
  });

  it('Focus in Chrome brings a tab of the group to the front of its window, opening the group', async () => {
    const chrome = await installed();
    const groupId = chrome.grant.body.groupId;
    chrome.group.collapsed = true;
    await chrome.authorize({ type: 'manage', action: 'focusTab', groupId, targetId: 'target-3' }, 'browser_control');
    expect(await chrome.execute({ operation: 'focusTab', groupId, targetId: 'target-3' })).toEqual({});
    expect(chrome.focused).toEqual([{ tabId: 3, windowId: 1 }]);
    expect(chrome.focusedWindows).toEqual([1]);
    expect(chrome.group.collapsed).toBe(false);
  });
});
