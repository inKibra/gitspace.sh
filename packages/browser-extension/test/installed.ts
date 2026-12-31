import { z } from 'zod';
import { expect } from 'bun:test';
import { createContext, runInContext } from 'node:vm';
import { Window, type ShadowRoot } from 'happy-dom';
import { BROWSER_EXTENSION_PROTOCOL, browserBase64, RuntimeAccountBrowserSignedGrantSchema, RuntimeBrowserCommentChromeRequestSchema, signRuntimeAccountBrowserAuthorization, signRuntimeAccountBrowserGrant, signRuntimeBrowserAuthorityCertificate, type RuntimeAccountBrowserAuthorizationBody, type RuntimeBrowserCommentThread, type RuntimeBrowserGroupPeople, type RuntimeBrowserShare } from '@gitspace/protocol-runtime';
import { extensionFiles } from '../src/index.js';

type Tab = { id: number; groupId: number; url: string; index: number; windowId: number; title?: string; width?: number; height?: number; favIconUrl?: string; status?: string };
type Group = { id: number; title: string; color: string; collapsed: boolean };
type Reply = Record<string, unknown> & { error?: string };
type DebuggerEvent = (source: { targetId: string }, method: string, params: object) => void;
type TabUpdated = (tabId: number, change: Record<string, unknown>, tab: Tab) => void;
type Sender = { id: string; url: string; tab?: { id: number; url: string }; frameId?: number };
type Listener = (message: Record<string, unknown>, sender: Sender, respond: (value: unknown) => void) => boolean | undefined;
/** One DevTools command the extension sent to a tab. */
export type DebuggerCommand = { targetId: string; method: string; params: Record<string, unknown> };
/** One script the extension ran in a tab's page (`chrome.scripting.executeScript`): `page.js`, or a function of it by
 * name with its command, as the page received it (a call that found no page script there is not one). */
export type PageScript = { tabId: number; world: string; file?: string; name?: string; command?: Record<string, unknown> };
/** A timer of the service worker or of a tab's page; a worker that stops leaves none of its own behind. */
type Timer = { id: number; at: number; run: () => void; page: boolean };
type Toolbar = { icon: Record<string, { width: number; colors: string[] }>; badge: string; title: string; badgeColor: string };
/** One request the extension made to its account, as the account received it. */
export type AccountRequest = { method: string; pathname: string; header: string | null; body: Uint8Array<ArrayBuffer> };
/** A Chrome download as `chrome.downloads` reports it. */
export type DownloadItem = { id: number; url: string; finalUrl: string; mime: string; filename: string; state: string; byExtensionId?: string };
/** The offscreen document's fake media: the recorder the extension made, and the stream it recorded. */
export type Recorder = { mimeType: string; slice: number; state: string; emit(bytes: Uint8Array<ArrayBuffer>): void };
/** The screencast commands the extension sent to a tab, in order: each start's parameters, and `stop`. */
export const screencasts = (commands: DebuggerCommand[], targetId: string) => commands.filter(entry => entry.targetId === targetId && ['Page.startScreencast', 'Page.stopScreencast'].includes(entry.method)).map(({ method, params }) => method === 'Page.startScreencast' ? params : 'stop');

const projectId = 'project';
const workspaceId = 'workspace';
/** What the fake debugger answers, by method; anything else answers `{}`. */
const ANSWERS: Record<string, object> = {
  'Page.getFrameTree': { frameTree: { frame: { id: 'main' } } },
  'Page.createIsolatedWorld': { executionContextId: 50 },
  'Page.getLayoutMetrics': { cssVisualViewport: { clientWidth: 1200, clientHeight: 800 } },
  'Page.captureScreenshot': { data: 'JPEG' },
};

/** Lets the extension's pending work finish: microtasks, and the host's crypto, which resolves on the event loop. */
export async function settle() {
  for (let turn = 0; turn < 20; turn++) {
    const loop = Promise.withResolvers<void>();
    setImmediate(loop.resolve);
    await loop.promise;
    for (let step = 0; step < 50; step++) await Promise.resolve();
  }
}

/** A 32×16 JPEG header, as a screencast frame (base64): enough for its size to be read. */
export const FRAME = browserBase64(Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x20, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0xff, 0xd9]));
/** A PNG as Chrome's favicon store serves it: the PNG signature and a byte of its own, so icons tell apart. */
export const png = (n: number) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
/** The icon `_favicon` serves for a page Chrome has no icon of. */
const DEFAULT_FAVICON = png(0);
/** A value as chrome.debugger and chrome.scripting pass it in a call's arguments: without the properties whose value
 * is null, at any depth (arrays keep their nulls). */
function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null).map(([key, entry]) => [key, withoutNulls(entry)]));
}

/** The installed service worker on a Chrome whose workspace group (Chrome group 7) holds an agent tab on each of
 * app.example, a.docs.example and bank.example; the grant has bank.example at interact (single steps only) and
 * news.example at read (looking only). Timers are fake (`advance`).
 * `local` seeds `chrome.storage.local`; `live` keeps the extension's own relay connection (`relay` completes it)
 * instead of a connected stand-in, which speaks `protocol` (an account that saves captures and downloads from 5) and,
 * with `activity`, takes each group's colour and agents in its reports, with `takeover`, take over, with
 * `comments`, this Chrome's comments, and with `captureTracks`, a capture's steps and layout. The account answers
 * uploads (`requests`, `uploads`), serves sealed drive files (`files`) and keeps the workspace's comment threads
 * (`commentThreads`, `commentRequests`); `hold` delays an upload request until the test lets it go. Capture's
 * offscreen document runs as Chrome would load it (`recorders`). `restart` stops the service worker and starts it
 * again on the same Chrome and IndexedDB. */
export async function installed(options: { local?: Record<string, unknown>; live?: boolean; protocol?: number; activity?: boolean; takeover?: boolean; comments?: boolean; captureTracks?: boolean; powers?: boolean; addTab?: boolean } = {}) {
  const root = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const workspace = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const identity = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  const pairingId = crypto.randomUUID();
  const placement = { kind: 'account-relay' as const, accountId: 'account', pairingId, generation: 1 };
  const now = Date.now();
  const issuedAt = new Date(now - 1000).toISOString();
  const expiresAt = new Date(now + 60_000).toISOString();
  const authority = await signRuntimeBrowserAuthorityCertificate({ accountId: 'account', projectId, workspaceId, publicKey: browserBase64(new Uint8Array(await crypto.subtle.exportKey('raw', workspace.publicKey))), issuedAt, expiresAt }, root.privateKey);
  // As the relay passes it on: parsed, in schema order.
  const grant = RuntimeAccountBrowserSignedGrantSchema.parse(await signRuntimeAccountBrowserGrant({ projectId, workspaceId, placement, groupId: crypto.randomUUID(), groupName: 'Checkout', source: 'relay', origins: ['app.example', '*.docs.example', 'bank.example', 'news.example'], stepsOnly: ['bank.example'], read: ['news.example'], expiresAt }, workspace.privateKey, authority));
  const key = 'group:' + JSON.stringify(['account', pairingId, projectId, workspaceId]);
  const state = new Map<string, unknown>([
    ['identity', { privateKey: identity.privateKey, publicKey: browserBase64(new Uint8Array(await crypto.subtle.exportKey('raw', root.publicKey))), trust: { accountId: 'account', publicKey: browserBase64(new Uint8Array(await crypto.subtle.exportKey('raw', root.publicKey))) }, pairingId, generation: 1 }],
    [key, { groupId: grant.body.groupId, chromeGroupId: 7, browserEpoch: 'epoch', members: { 1: { by: 'agent', site: null }, 2: { by: 'agent', site: null }, 3: { by: 'agent', site: null } } }],
  ]);
  const database = { transaction() {
    const tx = { oncomplete: () => {}, onerror: () => {}, onabort: () => {}, objectStore: () => ({
      get(key: string) { const request = { result: state.get(key), onsuccess: () => {}, onerror: () => {} }; queueMicrotask(() => request.onsuccess()); return request; },
      getAllKeys() { const request = { result: [...state.keys()], onsuccess: () => {}, onerror: () => {} }; queueMicrotask(() => request.onsuccess()); return request; },
      put(value: unknown, key: string) { state.set(key, value); },
      delete(key: string) { state.delete(key); },
    }) };
    queueMicrotask(() => tx.oncomplete()); return tx;
  } };
  const tabs = new Map<number, Tab>([1, 2, 3].map(id => [id, { id, groupId: 7, url: ['https://app.example/', 'https://a.docs.example/', 'https://bank.example/'][id - 1] ?? '', index: id, windowId: 1, title: 'Page' }]));
  const group: Group = { id: 7, title: 'Checkout', color: 'blue', collapsed: false };
  /** Chrome's tab groups by id; groups Chrome makes for `chrome.tabs.group` are numbered above 100. */
  const groups = new Map<number, Group>([[group.id, group]]);
  /** The tab in front, which the popup is about. */
  let activeTabId = 1;
  const local = new Map<string, unknown>(Object.entries(options.local ?? {}));
  /** `chrome.storage.session`: kept while Chrome runs, across service worker restarts. */
  const session = new Map<string, unknown>([['browserEpoch', 'epoch']]);
  const alarms = new Map<string, { when?: number; periodInMinutes?: number }>();
  const titles: string[] = [];
  const detached: string[] = [];
  const attached: string[] = [];
  const commands: DebuggerCommand[] = [];
  const sent: Array<Record<string, unknown>> = [];
  const listeners: Listener[] = [];
  const toolbar: Toolbar[] = [];
  const current: Toolbar = { icon: {}, badge: '', title: '', badgeColor: '' };
  const focused: Array<{ tabId: number; windowId: number }> = [];
  const ungrouped: number[] = [];
  /** Tabs the extension closed (`chrome.tabs.remove`), and windows it brought to the front. */
  const removed: number[] = [];
  const focusedWindows: number[] = [];
  /** URLs of the tabs the extension opened (`chrome.tabs.create`). */
  const opened: string[] = [];
  let clock = 0;
  let timerId = 0;
  const timers: Timer[] = [];
  let debuggerEvent: DebuggerEvent = () => {};
  let alarmListener: (alarm: { name: string }) => void = () => {};
  const tabUpdated: TabUpdated[] = [];
  const tabRemoved: Array<(tabId: number) => void> = [];
  const debuggerDetached: Array<(source: { targetId: string }) => void> = [];
  const tabActivated: Array<(info: { tabId: number; windowId: number }) => void> = [];
  /** Tests waiting for something the extension sends: checked again whenever a request reaches the account or a
   * message reaches the relay. */
  const waiters: Array<{ check: () => boolean; resolve: () => void }> = [];
  const notify = () => { for (const waiter of [...waiters]) if (waiter.check()) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(); } };
  /** Answers a debugger command instead of `ANSWERS` when it returns something. */
  let answer: (command: DebuggerCommand) => unknown = () => undefined;
  /** The relay connections the extension opened, in order. */
  const sockets: Array<{ readyState: number; bufferedAmount: number; sent: string[]; onmessage?: (event: { data: string }) => void; onclose?: () => void; close(): void }> = [];
  class WebSocket {
    static OPEN = 1;
    readyState = 0;
    /** Bytes sent but not yet on the network; a test sets it to back the connection up. */
    bufferedAmount = 0;
    sent: string[] = [];
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    constructor() { sockets.push(this); notify(); }
    send(value: string) { this.sent.push(value); sent.push(JSON.parse(value)); notify(); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.(); }
  }
  /** A canvas that keeps the colours drawn on it, gradient stops included, as the icon's image. */
  class OffscreenCanvas {
    constructor(readonly width: number, readonly height = width) {}
    getContext() {
      const colors: string[] = [];
      const width = this.width;
      const gradient = { addColorStop: (_offset: number, color: string) => { colors.push(color); } };
      return new Proxy({}, {
        get: (_target, property) => property === 'getImageData' ? () => ({ width, colors }) : property === 'createLinearGradient' ? () => gradient : () => {},
        set: (_target, property, value) => { if ((property === 'fillStyle' || property === 'strokeStyle') && typeof value === 'string') colors.push(value); return true; },
      });
    }
    async convertToBlob() { return new Blob([Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }); }
  }
  const record = () => { toolbar.push({ ...current }); };

  // The account: uploads in parts, sealed drive files, and this Chrome's shares.
  const requests: AccountRequest[] = [];
  const uploads = new Map<string, { begin: Record<string, unknown>; parts: Uint8Array<ArrayBuffer>[]; completed: boolean; aborted: boolean }>();
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const shares = new Map<string, RuntimeBrowserShare>();
  /** Pairing details by the short code GitSpace showed for them; the account answers each code once. */
  const pairingCodes = new Map<string, object>();
  /** Files beside the extension's own in its folder, by name (`pairing.json` from `gitspace browser install`). */
  const folder = new Map<string, string>();
  const held: Array<{ matches: (request: AccountRequest) => boolean; release: Promise<void> }> = [];
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  /** Chrome's favicon store as `_favicon` serves it, by page; a page it has none of gets `DEFAULT_FAVICON`. */
  const favicons = new Map<string, Uint8Array<ArrayBuffer>>();
  /** A share request (`POST /api/browser-relay/shares`): a share made (the account answers its link), or ended. */
  const shareRequest = (request: AccountRequest) => {
    const body = JSON.parse(new TextDecoder().decode(request.body));
    if (body.op === 'create') {
      const shareId = crypto.randomUUID();
      const tab = [...tabs.values()].find(entry => `target-${entry.id}` === body.targetId);
      const share: RuntimeBrowserShare = { shareId, link: `https://account.gitspace.test/s/${shareId}#${'k'.repeat(43)}`, pairingId, browser: 'Chrome', targetId: body.targetId, workspace: null, page: { url: tab?.url ?? '', title: tab?.title ?? '' }, comment: body.comment, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + body.expiresInMinutes * 60_000).toISOString(), endedAt: null, endReason: null, viewers: [], audit: [] };
      shares.set(shareId, share);
      return json({ status: 'ok', value: { share } });
    }
    const share = shares.get(body.shareId);
    if (body.op !== 'revoke' || !share) return new Response(JSON.stringify({ status: 'error', error: { code: 'SHARE_UNKNOWN', message: 'Unknown share' } }), { status: 404 });
    Object.assign(share, { endedAt: new Date().toISOString(), endReason: 'revoked' });
    return json({ status: 'ok', value: { share } });
  };
  /** The account's comments of the workspace (`POST /api/browser-relay/comments`, checked as the account checks them):
   * threads by id, and each request as it came. */
  const commentThreads = new Map<string, RuntimeBrowserCommentThread>();
  const commentRequests: Array<Record<string, unknown>> = [];
  const commentRequest = (request: AccountRequest) => {
    const body = RuntimeBrowserCommentChromeRequestSchema.parse(JSON.parse(new TextDecoder().decode(request.body)));
    commentRequests.push(JSON.parse(new TextDecoder().decode(request.body)));
    const by = { kind: 'person' as const, name: 'Bradley', guest: false };
    if (body.op === 'list') return json({ status: 'ok', value: { threads: [...commentThreads.values()].filter(thread => thread.root.page.url === body.url), name: 'Bradley' } });
    if (body.op === 'comment') {
      const id = crypto.randomUUID();
      const thread = { root: { id, threadId: id, parentId: null, source: body.capture ? { kind: 'capture' as const, ...body.capture } : { kind: 'chrome' as const, pairingId }, page: body.page, anchor: body.crop ? { ...body.anchor, cropFile: `browser/comments/${id}.jpg` } : body.anchor, by, text: body.text, createdAt: new Date().toISOString(), resolved: null }, replies: [] };
      commentThreads.set(id, thread);
      return json({ status: 'ok', value: { thread } });
    }
    const thread = commentThreads.get(body.threadId);
    if (!thread) return new Response(JSON.stringify({ status: 'error', error: { code: 'COMMENT_UNKNOWN', message: 'Unknown comment thread' } }), { status: 404 });
    if (body.op === 'reply') thread.replies.push({ ...thread.root, id: crypto.randomUUID(), parentId: thread.root.id, anchor: null, by, text: body.text, createdAt: new Date().toISOString(), resolved: null });
    else thread.root.resolved = body.reopen ? null : { by: 'Bradley', at: new Date().toISOString() };
    return json({ status: 'ok', value: { thread } });
  };
  /** The workspaces the account lists to this Chrome's popup (`POST /api/browser-relay/workspaces`), and each request
   * as it came. Adding a tab works as the relay does it: for the workspace of this Chrome's grant, its step (`tabs`)
   * makes or renews its group and the tab joins it (`adoptTab`); a workspace of a project that has not approved this
   * Chrome, or one the account does not know, is refused. */
  const workspaces: Array<{ projectId: string; project: string; workspaceId: string; name: string; approved: boolean }> = [];
  const workspaceRequests: Array<Record<string, unknown>> = [];
  /** Whom the account says the workspace's app can be used as, and where that app is. */
  const groupPeople: RuntimeBrowserGroupPeople = { people: [], hosts: [], google: null };
  /** Chrome's cookies, and the tabs the extension loaded again. */
  const cookies: Array<{ name: string; value: string; domain: string; hostOnly: boolean; path: string; secure: boolean; httpOnly: boolean; sameSite: string }> = [];
  const reloads: number[] = [];
  const groupRemoved: Array<(group: { id: number }) => void> = [];
  const workspaceRequest = async (request: AccountRequest) => {
    const body = JSON.parse(new TextDecoder().decode(request.body));
    workspaceRequests.push(body);
    if (body.op === 'list') return json({ status: 'ok', value: { workspaces } });
    if (body.op === 'people') return json({ status: 'ok', value: groupPeople });
    const chosen = workspaces.find(item => item.projectId === body.projectId && item.workspaceId === body.workspaceId);
    if (!chosen?.approved) return new Response(JSON.stringify({ status: 'error', error: { code: 'WORKSPACE_CHROME_UNAPPROVED', message: `This Chrome isn't approved in ${chosen?.project ?? 'that project'}` } }), { status: 403 });
    if (chosen.projectId !== projectId || chosen.workspaceId !== workspaceId) return new Response(JSON.stringify({ status: 'error', error: { code: 'WORKSPACE_UNKNOWN', message: 'That is not an active workspace of this account' } }), { status: 404 });
    await authorize({ type: 'execute', args: { action: 'tabs', source: 'relay', pairingId }, grant }, 'browser');
    await execute({ operation: 'tabs', groupId: grant.body.groupId });
    try { await execute({ operation: 'adoptTab', groupId: grant.body.groupId, targetId: body.targetId }); }
    catch (error) { return new Response(JSON.stringify({ status: 'error', error: { code: 'WORKSPACE_ADD_REFUSED', message: error instanceof Error ? error.message : String(error) } }), { status: 409 }); }
    return json({ status: 'ok', value: { groupId: grant.body.groupId } });
  };
  const fetch = async (input: URL | string, init: { method?: string; headers?: Record<string, string>; body?: Uint8Array<ArrayBuffer> | string; credentials?: string } = {}) => {
    const url = new URL(String(input));
    if (url.protocol === 'chrome-extension:' && url.pathname === '/_favicon/') return new Response(favicons.get(url.searchParams.get('pageUrl') ?? '') ?? DEFAULT_FAVICON);
    if (url.protocol === 'chrome-extension:' && folder.has(url.pathname.slice(1))) return new Response(folder.get(url.pathname.slice(1)));
    if (url.origin !== 'https://account.gitspace.test') throw new Error(`Unexpected fetch of ${url.href}`);
    if (url.pathname.startsWith('/files/')) {
      const bytes = files.get(url.pathname);
      return bytes ? new Response(bytes) : new Response('Not found', { status: 404 });
    }
    const request = { method: init.method ?? 'GET', pathname: url.pathname, header: init.headers?.['x-gitspace-browser-upload'] ?? null, body: typeof init.body === 'string' ? new TextEncoder().encode(init.body) : init.body ?? new Uint8Array(0) };
    requests.push(request);
    notify();
    for (const hold of held) if (hold.matches(request)) await hold.release;
    if (request.method === 'POST' && url.pathname === '/api/browser-relay/shares') return shareRequest(request);
    if (request.method === 'POST' && url.pathname === '/api/browser-relay/comments') return commentRequest(request);
    if (request.method === 'POST' && url.pathname === '/api/browser-relay/workspaces') return workspaceRequest(request);
    if (request.method === 'POST' && url.pathname === '/api/browser-relay/pairing-code') {
      const code = String(JSON.parse(new TextDecoder().decode(request.body)).code), details = pairingCodes.get(code);
      pairingCodes.delete(code);
      return details ? json({ status: 'ok', value: details }) : new Response(JSON.stringify({ error: { code: 'PAIRING_CODE_REJECTED', message: 'That code is wrong, used or expired.' } }), { status: 404 });
    }
    if (request.method === 'POST' && url.pathname === '/api/browser-relay/uploads') {
      const begin = JSON.parse(new TextDecoder().decode(request.body));
      const id = `upload-${uploads.size + 1}`;
      uploads.set(id, { begin, parts: [], completed: false, aborted: false });
      return json({ status: 'ok', value: { link: `${url.origin}/api/uploads/${id}`, expiresAt: new Date(Date.now() + 900_000).toISOString(), path: `drive://workspace/${begin.file ?? begin.name}` } });
    }
    // The upload's link: parts numbered from 1, each the next one, then complete or abandon.
    const [api, route, uploadId, step, index] = url.pathname.split('/').slice(1);
    const upload = api === 'api' && route === 'uploads' && uploadId ? uploads.get(uploadId) : undefined;
    if (!upload) return new Response(JSON.stringify({ status: 'error', error: { code: 'UPLOAD_LINK_UNKNOWN', message: 'Unknown upload link' } }), { status: 404 });
    if (request.method === 'PUT' && step === 'parts') {
      if (Number(index) !== upload.parts.length + 1) return new Response(JSON.stringify({ status: 'error', error: { code: 'UPLOAD_PART_REFUSED', message: `Expected part ${upload.parts.length + 1}` } }), { status: 409 });
      upload.parts.push(request.body);
      return json({ status: 'ok', value: { received: upload.parts.reduce((sum, part) => sum + part.byteLength, 0) } });
    }
    if (request.method === 'POST' && step === 'complete') { upload.completed = true; const size = upload.parts.reduce((sum, part) => sum + part.byteLength, 0); return json({ status: 'ok', value: { path: `drive://workspace/${upload.begin.file ?? upload.begin.name}`, size, mediaType: upload.begin.mediaType } }); }
    if (request.method === 'DELETE' && step === undefined) { upload.aborted = true; return json({ status: 'ok', value: {} }); }
    throw new Error(`Unexpected account request ${request.method} ${url.pathname}`);
  };
  /** Holds the account's answer to matching upload requests until `release` runs. */
  const hold = (matches: (request: AccountRequest) => boolean) => { const gate = Promise.withResolvers<void>(); held.push({ matches, release: gate.promise }); return gate.resolve; };
  /** The bytes of a completed upload, by what it began as. */
  const uploaded = (matches: (begin: Record<string, unknown>) => boolean) => [...uploads.values()].filter(upload => upload.completed && matches(upload.begin)).map(upload => ({ begin: upload.begin, bytes: Buffer.concat(upload.parts) }));

  // Chrome's downloads.
  let downloadCreated: (item: DownloadItem) => void = () => {};
  const downloadItems = new Map<number, DownloadItem>();
  const downloadCalls: string[] = [];

  // The offscreen document, loaded when the extension creates it.
  const offscreenListeners: Listener[] = [];
  let offscreenOpen = false;
  const offscreenCreated: object[] = [];
  const recorders: Recorder[] = [];
  const streamIds: Array<{ targetTabId: number }> = [];
  const captureGrants = new Set<number>();
  /** The manifest's version as `chrome.runtime.getManifest` gives it, to the worker and to the extension's page world. */
  const getManifest = () => ({ version: '5.7.0' });
  const workerSender = { id: 'extension', url: 'chrome-extension://extension/background.js' };
  const offscreenSender = { id: 'extension', url: 'chrome-extension://extension/offscreen.html' };
  /** Delivers a runtime message as Chrome does: to every listener of the other contexts; the first to answer wins. */
  const deliver = (to: Listener[], message: Record<string, unknown>, sender: Sender) => {
    const reply = Promise.withResolvers<unknown>();
    let waiting = false;
    for (const listener of to) if (listener(message, sender, reply.resolve) === true) waiting = true;
    if (!waiting) { if (!to.length) reply.reject(new Error('Could not establish connection. Receiving end does not exist.')); else reply.resolve(undefined); }
    return reply.promise;
  };
  const loadOffscreen = () => {
    class MediaRecorder {
      static isTypeSupported(type: string) { return type === 'video/webm;codecs=vp9,opus'; }
      state = 'inactive';
      slice = 0;
      ondataavailable: (event: { data: Blob }) => void = () => {};
      onstop: () => void = () => {};
      constructor(readonly stream: object, readonly options: { mimeType: string }) {
        const recorder = this;
        recorders.push({ mimeType: options.mimeType, get slice() { return recorder.slice; }, get state() { return recorder.state; }, emit: bytes => recorder.ondataavailable({ data: new Blob([bytes]) }) });
      }
      start(slice: number) { this.state = 'recording'; this.slice = slice; }
      stop() { this.state = 'inactive'; this.ondataavailable({ data: new Blob([Uint8Array.from([9, 9])]) }); queueMicrotask(() => this.onstop()); }
    }
    type Track = { kind: string; readyState: string; enabled: boolean; stop(): void; clone(): Track; addEventListener(): void };
    const track = (kind: string): Track => ({ kind, readyState: 'live', enabled: true, stop() { this.readyState = 'ended'; }, clone: () => track(kind), addEventListener() {} });
    class MediaStream { constructor(readonly tracks: Track[]) {} getTracks() { return this.tracks; } }
    const context = createContext({
      chrome: { runtime: { id: 'extension', onMessage: { addListener: (listener: Listener) => { offscreenListeners.push(listener); } }, sendMessage: (message: Record<string, unknown>) => deliver(listeners, message, offscreenSender) } },
      navigator: { mediaDevices: { getUserMedia: async (constraints: { video: { mandatory: { chromeMediaSourceId: string } } }) => {
        if (!constraints.video.mandatory.chromeMediaSourceId.startsWith('stream-')) throw new Error('Invalid stream');
        const tracks = [track('video'), track('audio')];
        return { getTracks: () => tracks, getVideoTracks: () => tracks.slice(0, 1), getAudioTracks: () => tracks.slice(1) };
      } } },
      AudioContext: class { createMediaStreamSource() { return { connect() {} }; } destination = {}; async close() {} },
      ImageCapture: class { async grabFrame() { return { width: 1280, height: 720 }; } },
      MediaRecorder, MediaStream, OffscreenCanvas, fetch, crypto, TextEncoder, URL, atob, btoa, Uint8Array, console, Blob,
      setTimeout: (run: () => void, ms = 0) => { timerId++; timers.push({ id: timerId, at: clock + ms, run, page: false }); return timerId; },
      clearTimeout: (id: number) => { const index = timers.findIndex(timer => timer.id === id); if (index >= 0) timers.splice(index, 1); },
      setInterval: () => 0, clearInterval: () => {},
    });
    runInContext(extensionFiles('https://account.gitspace.test')['offscreen.js'] ?? '', context);
  };

  /** Each tab's page as Chrome keeps it, whatever the service worker does: a window where the extension's scripts run
   * in its own world (`chrome.scripting.executeScript`) and from where that world messages the worker, as this
   * extension's content script of the tab's main frame. `roots` are the closed shadow roots drawn there, which a page
   * never gets. Its timers run on the fake clock. */
  const pages = new Map<number, { window: Window; roots: ShadowRoot[] }>();
  const pageScripts: PageScript[] = [];
  const pageSender = (tabId: number, frameId = 0): Sender => ({ id: 'extension', url: tabs.get(tabId)?.url ?? '', tab: { id: tabId, url: tabs.get(tabId)?.url ?? '' }, frameId });
  const pageOf = (tabId: number) => {
    const found = pages.get(tabId);
    if (found) return found;
    const tab = tabs.get(tabId);
    if (!tab) throw new Error(`No tab with id: ${tabId}.`);
    const window = new Window({ url: tab.url, width: 1024, height: 768 });
    const roots: ShadowRoot[] = [];
    const attach = window.HTMLElement.prototype.attachShadow;
    window.HTMLElement.prototype.attachShadow = function (init) { const root = attach.call(this, init); roots.push(root); return root; };
    // happy-dom has no Web Animations, which the overlay's pulses and presses use: they run with no effect here.
    Object.assign(window.Element.prototype, { animate: () => ({ finished: Promise.resolve() }) });
    Object.assign(window, {
      chrome: { runtime: { id: 'extension', getManifest, sendMessage: (message: Record<string, unknown>) => deliver(listeners, message, pageSender(tabId)) } },
      setTimeout: (run: () => void, ms = 0) => { timerId++; timers.push({ id: timerId, at: clock + ms, run, page: true }); return timerId; },
      clearTimeout: (id: number) => { const index = timers.findIndex(timer => timer.id === id); if (index >= 0) timers.splice(index, 1); },
      setInterval: () => 0, clearInterval: () => {},
    });
    const page = { window, roots };
    pages.set(tabId, page);
    return page;
  };

  const chrome = {
    runtime: {
      id: 'extension', getURL: (path: string) => `chrome-extension://extension/${path}`, getManifest, getPlatformInfo: async () => ({ os: 'win', arch: 'x86-64' }), onMessage: { addListener: (listener: Listener) => { listeners.push(listener); } }, onStartup: { addListener() {} },
      getContexts: async () => offscreenOpen ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [],
      sendMessage: (message: Record<string, unknown>) => deliver(offscreenListeners, message, workerSender),
    },
    storage: {
      local: {
        get: async (keys: string | string[]) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter(key => local.has(key)).map(key => [key, local.get(key)])),
        set: async (values: Record<string, unknown>) => { for (const [key, value] of Object.entries(values)) local.set(key, value); },
        remove: async (keys: string | string[]) => { for (const key of Array.isArray(keys) ? keys : [keys]) local.delete(key); },
      },
      session: {
        get: async (keys: string | string[]) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter(key => session.has(key)).map(key => [key, session.get(key)])),
        set: async (values: Record<string, unknown>) => { for (const [key, value] of Object.entries(values)) session.set(key, value); },
      },
    },
    debugger: {
      getTargets: async () => [...tabs.values()].map(tab => ({ id: `target-${tab.id}`, tabId: tab.id, type: 'page', title: 'Page', url: tab.url })),
      attach: async (source: { targetId: string }) => { attached.push(source.targetId); },
      detach: async (source: { targetId: string }) => { detached.push(source.targetId); },
      sendCommand: async (source: { targetId: string }, method: string, params: Record<string, unknown> = {}) => {
        // As Chrome's chrome.debugger does: properties whose value is null leave a call's arguments, at any depth.
        const sent = method === 'Runtime.callFunctionOn' && Array.isArray(params.arguments) ? { ...params, arguments: params.arguments.map(argument => withoutNulls(argument)) } : params;
        const command = { targetId: source.targetId, method, params: sent };
        commands.push(command);
        return answer(command) ?? ANSWERS[method] ?? {};
      },
      onEvent: { addListener: (listener: DebuggerEvent) => { debuggerEvent = listener; } }, onDetach: { addListener: (listener: (source: { targetId: string }) => void) => { debuggerDetached.push(listener); } },
    },
    scripting: {
      // As Chrome runs them: in the tab's page, with the arguments passed as Chrome passes them (no null properties),
      // answering what the script resolved to.
      executeScript: async ({ target, world = 'ISOLATED', func, args = [], files }: { target: { tabId: number; frameIds?: number[] }; world?: string; func?: object; args?: unknown[]; files?: string[] }) => {
        const { window } = pageOf(target.tabId);
        for (const file of files ?? []) { pageScripts.push({ tabId: target.tabId, world, file }); window.eval(extensionFiles('https://account.gitspace.test')[file] ?? ''); }
        if (!func) return [{ frameId: 0, result: null }];
        const passed = z.array(z.unknown()).parse(JSON.parse(JSON.stringify(withoutNulls(args))));
        const [, name, json] = passed;
        const result: unknown = await window.eval(`(${String(func)})`)(...passed);
        // A call that found no page script in the document (null) reached no function of it.
        if (result !== null) pageScripts.push({ tabId: target.tabId, world, ...(typeof name === 'string' && typeof json === 'string' ? { name, command: z.record(z.string(), z.unknown()).parse(JSON.parse(json)) } : {}) });
        notify();
        return [{ frameId: 0, result: result === undefined ? null : JSON.parse(JSON.stringify(result)) }];
      },
    },
    tabs: {
      get: async (id: number) => tabs.get(id),
      query: async (query: { groupId?: number; active?: boolean }) => [...tabs.values()].filter(tab => (!query.active || tab.id === activeTabId) && (query.groupId === undefined || tab.groupId === query.groupId)),
      reload: async (tabId: number) => { reloads.push(tabId); },
      update: async (tabId: number) => { focused.push({ tabId, windowId: tabs.get(tabId)?.windowId ?? -1 }); },
      /** Tabs the extension opened, by URL. */
      create: async ({ url }: { url: string }) => { opened.push(url); return { id: 1000 + opened.length, url }; },
      ungroup: async (tabId: number) => { ungrouped.push(tabId); },
      // Like Chrome: the tab goes, and `onRemoved` reports it.
      remove: async (ids: number | number[]) => { for (const id of [ids].flat()) { removed.push(id); tabs.delete(id); for (const listener of tabRemoved) listener(id); } },
      // Like Chrome: a new group when none is named, and each tab that moved reports its group.
      group: async ({ tabIds, groupId }: { tabIds: number[]; groupId?: number }) => {
        const id = groupId ?? 100 + groups.size;
        if (!groups.has(id)) groups.set(id, { id, title: '', color: 'grey', collapsed: false });
        for (const tab of tabIds.flatMap(tabId => tabs.get(tabId) ?? [])) { tab.groupId = id; for (const listener of tabUpdated) listener(tab.id, { groupId: id }, tab); }
        return id;
      },
      onUpdated: { addListener: (listener: TabUpdated) => { tabUpdated.push(listener); } }, onCreated: { addListener() {} }, onRemoved: { addListener: (listener: (tabId: number) => void) => { tabRemoved.push(listener); } },
      onActivated: { addListener: (listener: (info: { tabId: number; windowId: number }) => void) => { tabActivated.push(listener); } },
    },
    tabGroups: {
      get: async (id: number) => { const found = groups.get(id); if (!found) throw new Error(`No group with id: ${id}.`); return { ...found }; },
      update: async (id: number, change: Partial<Group>) => { const found = groups.get(id); if (!found) throw new Error(`No group with id: ${id}.`); Object.assign(found, change); if (change.title !== undefined) titles.push(change.title); },
      onRemoved: { addListener: (listener: (group: { id: number }) => void) => { groupRemoved.push(listener); } },
    },
    cookies: {
      getAll: async () => cookies.map(cookie => ({ ...cookie })),
      set: async ({ url, domain, ...cookie }: { url: string; domain?: string; name: string; value: string; path?: string }) => {
        const entry = { path: '/', secure: false, httpOnly: false, sameSite: 'unspecified', hostOnly: domain === undefined, domain: domain ?? new URL(url).hostname, ...cookie };
        const at = cookies.findIndex(other => other.name === entry.name && other.domain === entry.domain && other.path === entry.path);
        cookies.splice(at < 0 ? cookies.length : at, 1, entry);
      },
      remove: async ({ url, name }: { url: string; name: string }) => { const { hostname, pathname } = new URL(url), at = cookies.findIndex(cookie => cookie.name === name && cookie.domain.replace(/^\./u, '') === hostname && pathname.startsWith(cookie.path)); if (at >= 0) cookies.splice(at, 1); },
    },
    webRequest: { onBeforeRequest: { addListener() {} } },
    windows: { update: async (windowId: number, change: { focused?: boolean }) => { if (change.focused) focusedWindows.push(windowId); } },
    alarms: {
      create: async (name: string, info: { when?: number; periodInMinutes?: number }) => { alarms.set(name, info); },
      clear: async (name: string) => alarms.delete(name),
      onAlarm: { addListener: (listener: (alarm: { name: string }) => void) => { alarmListener = listener; } },
    },
    action: {
      setIcon: async ({ imageData }: { imageData: Toolbar['icon'] }) => { current.icon = imageData; record(); },
      setBadgeText: async ({ text }: { text: string }) => { current.badge = text; },
      setBadgeBackgroundColor: async ({ color }: { color: string }) => { current.badgeColor = color; },
      setBadgeTextColor: async () => {},
      setTitle: async ({ title }: { title: string }) => { current.title = title; record(); },
    },
    downloads: {
      onCreated: { addListener: (listener: (item: DownloadItem) => void) => { downloadCreated = listener; } },
      cancel: async (id: number) => { downloadCalls.push(`cancel:${id}`); const item = downloadItems.get(id); if (item && item.state === 'in_progress') item.state = 'interrupted'; },
      search: async ({ id }: { id: number }) => { const item = downloadItems.get(id); return item ? [{ ...item }] : []; },
      removeFile: async (id: number) => { downloadCalls.push(`removeFile:${id}`); },
      erase: async ({ id }: { id: number }) => { downloadCalls.push(`erase:${id}`); downloadItems.delete(id); },
    },
    tabCapture: {
      getMediaStreamId: async (options: { targetTabId: number }) => {
        streamIds.push(options);
        if (!captureGrants.has(options.targetTabId)) throw new Error('Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.');
        return `stream-${options.targetTabId}`;
      },
    },
    offscreen: {
      createDocument: async (parameters: object) => { offscreenCreated.push(parameters); offscreenOpen = true; loadOffscreen(); },
      closeDocument: async () => { offscreenOpen = false; offscreenListeners.length = 0; },
    },
  };
  /** Starts the service worker: a worker that stopped leaves no listener and no timer behind. */
  const start = async () => {
    for (const registered of [listeners, tabUpdated, tabRemoved, debuggerDetached, tabActivated, groupRemoved]) registered.length = 0;
    for (const timer of timers.filter(entry => !entry.page)) timers.splice(timers.indexOf(timer), 1);
    const started = createContext({
      // The host's Date, so a test's setSystemTime moves the extension's clock too.
      chrome, crypto, TextEncoder, URL, atob, btoa, console, Uint8Array, WebSocket, OffscreenCanvas, fetch, Date,
      navigator: { userAgent: 'Chrome/140.0.0.0' },
      setTimeout: (run: () => void, ms = 0) => { timerId++; timers.push({ id: timerId, at: clock + ms, run, page: false }); return timerId; },
      clearTimeout: (id: number) => { const index = timers.findIndex(timer => timer.id === id); if (index >= 0) timers.splice(index, 1); },
      indexedDB: { open() { const request = { result: database, onsuccess: () => {}, onerror: () => {} }; queueMicrotask(() => request.onsuccess()); return request; } },
      sent, notify,
    });
    runInContext(extensionFiles('https://account.gitspace.test')['background.js'] ?? '', started);
    if (!options.live) runInContext(`socket = { readyState: 1, send: value => { sent.push(JSON.parse(value)); notify(); }, close() { this.readyState = 3; } }; connected = true; accountProtocol = ${options.protocol ?? 4}; accountActivity = ${options.activity === true}; accountTakeover = ${options.takeover === true}; accountComments = ${options.comments === true}; accountCaptureTracks = ${options.captureTracks === true}; accountPowers = ${options.powers === true}; accountAddTab = ${options.addTab === true};`, started);
    await settle();
    return started;
  };
  let context = await start();
  const restart = async () => { context = await start(); };
  /** Runs the timers due within `ms` of fake time, in order. */
  const advance = async (ms: number) => {
    clock += ms;
    for (let due = timers.filter(timer => timer.at <= clock).sort((a, b) => a.at - b.at); due.length; due = timers.filter(timer => timer.at <= clock).sort((a, b) => a.at - b.at)) {
      for (const timer of due) { timers.splice(timers.indexOf(timer), 1); timer.run(); }
      await settle();
    }
  };
  const execute = (message: object): Promise<unknown> => runInContext('execute(message)', Object.assign(context, { message }));
  /** Signs and hands the extension one authorization of the workspace: a script (`browser.run`) by default. */
  const authorize = async (command: RuntimeAccountBrowserAuthorizationBody['command'], tool: 'browser' | 'browser_control') => {
    const attemptId = crypto.randomUUID();
    const authorization = await signRuntimeAccountBrowserAuthorization({
      scope: { projectId, workspaceId, conversationId: 'conversation', taskId: 'task', requestId: 'request', attemptId, placement, conversationKind: 'main' },
      issuedAt, expiresAt, dispatch: { version: 1, tool, deadlineAt: expiresAt, replay: 'unsafe' }, command,
    }, workspace.privateKey, authority);
    await execute({ operation: 'authorize', authorization });
    return attemptId;
  };
  /** The workspace's group grant signed again with `fields` (powers, Everything), as the workspace signs it. */
  const signGrant = async (fields: { powers?: ('record' | 'debug' | 'storage')[]; everything?: { expiresAt: string } }) => RuntimeAccountBrowserSignedGrantSchema.parse(await signRuntimeAccountBrowserGrant({ ...grant.body, ...fields }, workspace.privateKey, authority));
  const begin = (sites?: string[]) => authorize({ type: 'execute', args: { action: 'run', source: 'relay', script: 'await page.goto("https://app.example/")', ...(sites ? { sites } : {}) }, grant }, 'browser');
  /** The account asks for a preview of one group tab, signed for that tab. */
  const preview = async (targetId: string) => {
    await authorize({ type: 'manage', action: 'preview', groupId: grant.body.groupId, targetId }, 'browser_control');
    return execute({ operation: 'preview', groupId: grant.body.groupId, targetId });
  };
  /** The popup asks the service worker; with `waitFor`, the answer may wait on other work the test does meanwhile. */
  const popup = async (message: object) => {
    const reply = Promise.withResolvers<Reply>();
    expect(listeners.some(listener => listener({ ...message }, { id: 'extension', url: chrome.runtime.getURL('popup.html') }, value => reply.resolve(value as Reply)) === true)).toBe(true);
    const result = await reply.promise;
    await settle();
    return result;
  };
  /** Chrome reports a debugger event of a tab; what follows from it has happened once this resolves. */
  const pageEvent = async (targetId: string, method: string, params: object) => { debuggerEvent({ targetId }, method, params); await settle(); };
  /** Chrome reports a download it began. */
  const download = async (item: DownloadItem) => { downloadItems.set(item.id, item); downloadCreated(item); await settle(); };
  /** Resolves once `check` holds, as requests reach the account and messages the relay (uploads hash and sign on the
   * host's crypto threads, so they finish on no fixed turn), then lets the work that follows finish. */
  const waitFor = async (check: () => boolean) => {
    if (!check()) { const done = Promise.withResolvers<void>(); waiters.push({ check, resolve: done.resolve }); await done.promise; }
    await settle();
  };
  /** Chrome fires an alarm. */
  const alarm = async (name: string) => { alarmListener({ name }); await settle(); };
  /** The account answers the connection the extension opens: the pairing handshake, then ready at `protocol`, with
   * `ready`'s other fields. Each step waits for what the extension says before it, which it signs on the host's crypto
   * threads: it closes a connection that goes on too early. */
  const relay = async (protocol = BROWSER_EXTENSION_PROTOCOL, ready: Record<string, unknown> = {}) => {
    await waitFor(() => sockets.at(-1)?.readyState === 0);
    const socket = sockets.at(-1);
    if (!socket) throw new Error('The extension opened no relay connection');
    const said = (field: string) => waitFor(() => socket.sent.some(message => field in JSON.parse(message)));
    socket.readyState = 1;
    socket.onmessage?.({ data: JSON.stringify({ pairing: 'challenge', serverNonce: 'a'.repeat(64) }) }); await said('proof');
    socket.onmessage?.({ data: JSON.stringify({ pairing: 'server' }) }); await said('hello');
    socket.onmessage?.({ data: JSON.stringify({ ...ready, ready: true, protocol }) }); await settle();
  };
  /** The relay sends a message on the extension's latest connection; what follows from it has happened once this
   * resolves. */
  const fromRelay = async (message: object) => { sockets.at(-1)?.onmessage?.({ data: JSON.stringify(message) }); await settle(); };
  let asked = 0;
  /** The relay sends a request with an id and waits for the extension's answer: its result, or its error thrown. */
  const ask = async (message: object): Promise<unknown> => {
    const id = `relay-${++asked}`;
    await fromRelay({ id, ...message });
    await waitFor(() => sent.some(entry => entry.id === id));
    const reply = sent.find(entry => entry.id === id);
    if (typeof reply?.error === 'object' && reply.error !== null && 'message' in reply.error) throw new Error(String(reply.error.message));
    return reply?.result;
  };
  /** Chrome reports a tab changed (`change`, as `chrome.tabs.onUpdated` gives it). */
  const updateTab = async (tabId: number, change: Partial<Tab>) => {
    const tab = tabs.get(tabId);
    if (!tab) throw new Error(`No tab ${tabId}`);
    Object.assign(tab, change);
    for (const listener of tabUpdated) listener(tabId, change, tab);
    await settle();
  };
  /** The tab goes to `url`: a new document (nothing an extension drew on the last one), then Chrome reports it loaded. */
  const navigate = async (tabId: number, url: string) => {
    pages.delete(tabId);
    await updateTab(tabId, { url, status: 'complete' });
  };
  /** You close a tab: Chrome removes it and its page, and the debugger leaves it. */
  const closeTab = async (tabId: number) => {
    tabs.delete(tabId);
    pages.delete(tabId);
    for (const listener of tabRemoved) listener(tabId);
    for (const listener of debuggerDetached) listener({ targetId: `target-${tabId}` });
    await settle();
  };
  /** The popup as Chrome shows it, on the tab in front: its page with `popup.js` (React) rendered, asking this service
   * worker. `copied` is what it put on the clipboard; `rendered` resolves once what the worker answered shows (React
   * renders on the page's timers); `close` it after the test. Its stylesheet is not loaded. */
  const openPopup = async () => {
    // The page's own timers (React's, and the copy button's "Copied") run at once.
    const window = new Window({ url: 'chrome-extension://extension/popup.html', settings: { disableCSSFileLoading: true, handleDisabledFileLoadingAsSuccess: true, timer: { maxTimeout: 0 } } });
    const copied: string[] = [];
    const files = extensionFiles('https://account.gitspace.test');
    window.document.write((files['popup.html'] ?? '').replace('<script src="popup.js"></script>', ''));
    Object.assign(window, { chrome: { runtime: { sendMessage: (message: Record<string, unknown>) => deliver(listeners, message, { id: 'extension', url: chrome.runtime.getURL('popup.html') }) } }, setInterval: () => 0 });
    Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async (text: string) => { copied.push(text); } } });
    window.eval(files['popup.js'] ?? '');
    const rendered = async () => { await settle(); await window.happyDOM.waitUntilComplete(); await settle(); };
    await rendered();
    return { window, document: window.document, copied, rendered, close: () => window.happyDOM.close() };
  };
  /** The methods the extension sent to tabs through the debugger. */
  const sentCommands = () => commands.map(({ method }) => method);
  /** What the extension asked the overlay of each tab (`target-<tab id>`) to do, in order, as the overlay received it. */
  const overlays = (targetId: string) => pageScripts.filter(script => `target-${script.tabId}` === targetId && script.name === 'overlay').flatMap(script => script.command ? [script.command] : []);
  /** The extension's page world of a tab (`page.ts`) says something to the worker, as its overlay or capture bar does,
   * from the tab's main frame unless `frameId` names another; resolves once what follows has happened, with the
   * worker's reply to come (the page does not wait for it: a capture's start answers once its first frame came). */
  const fromPage = async (tabId: number, payload: string, frameId = 0) => { const reply = deliver(listeners, { gitspaceOverlay: payload }, pageSender(tabId, frameId)); await settle(); return { reply }; };
  /** Whether a request to the account is authorized as the account requires: an upload's begin, a share request and a
   * comment request carry this Chrome's signature over their label, method, path, body hash, time and nonce; a request
   * to an upload's link carries no signature at all. */
  const authorizedAsRequired = async (request: AccountRequest) => {
    const label = request.pathname === '/api/browser-relay/uploads' ? 'upload' : request.pathname === '/api/browser-relay/shares' ? 'share' : request.pathname === '/api/browser-relay/comments' ? 'comment' : request.pathname === '/api/browser-relay/workspaces' ? 'workspace' : null;
    if (!label) return request.pathname.startsWith('/api/uploads/') && request.header === null;
    if (!request.header) return false;
    const proof = JSON.parse(Buffer.from(request.header, 'base64url').toString());
    const digest = Buffer.from(await crypto.subtle.digest('SHA-256', request.body)).toString('hex');
    const message = `gitspace-browser-relay-v2:${label}:${proof.pairingId}:${proof.generation}:${request.method}:${request.pathname}:${digest}:${proof.issuedAt}:${proof.nonce}`;
    return proof.pairingId === pairingId && proof.generation === 1 && crypto.subtle.verify('Ed25519', identity.publicKey, Buffer.from(proof.signature, 'base64'), new TextEncoder().encode(message));
  };
  return {
    grant, tabs, group, groups, titles, detached, attached, commands, sentCommands, overlays, pageScripts, fromPage, page: pageOf, sent, local, alarms, sockets, toolbar, focused, focusedWindows, ungrouped, removed, opened, stored: state,
    requests, uploads, uploaded, files, shares, pairingCodes, folder, favicons, hold, authorizedAsRequired, downloadCalls, download, recorders, streamIds, captureGrants, offscreenCreated, isOffscreenOpen: () => offscreenOpen,
    commentThreads, commentRequests, workspaces, workspaceRequests, groupPeople, cookies, reloads, pairingId,
    /** You close a workspace's group: Chrome closes its tabs, and reports the group gone. */
    closeGroup: async (id: number) => { for (const tab of [...tabs.values()].filter(({ groupId }) => groupId === id)) tabs.delete(tab.id); groups.delete(id); for (const listener of groupRemoved) listener({ id }); await settle(); },
    execute, authorize, begin, signGrant, preview, popup, pageEvent, alarm, relay, fromRelay, ask, updateTab, navigate, closeTab, openPopup, advance, waitFor, restart,
    /** You bring a tab to the front of its window, as Chrome reports it (`chrome.tabs.onActivated`). */
    activate: (tabId: number) => { activeTabId = tabId; for (const listener of tabActivated) listener({ tabId, windowId: tabs.get(tabId)?.windowId ?? 1 }); },
    answer: (respond: (command: DebuggerCommand) => unknown) => { answer = respond; },
  };
}

export const command = (attemptId: string, targetId: string, method: string, params: object = {}) => ({ operation: 'command', attemptId, targetId, method, params });
