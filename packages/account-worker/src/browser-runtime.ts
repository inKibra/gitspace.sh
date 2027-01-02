import { z } from 'zod';
import { RuntimeAccountBrowserGrantSchema, RuntimeAccountBrowserGroupRowSchema, RuntimeBrowserShareExpirySchema, canonicalBrowserAuthorization, type BROWSER_SHARE_EXPIRIES_MINUTES, type RuntimeAccountBrowserAuthorization, type RuntimeAccountBrowserAuthorizationBody, type RuntimeAccountBrowserGrant, type RuntimeBrowserArguments, type RuntimeBrowserCapture, type RuntimeBrowserConnectedTab, type RuntimeBrowserShare, type RuntimeToolResult } from '@gitspace/protocol-runtime';
import { performBrowserAction, type BrowserSemanticTab } from '@gitspace/runtime-machine/browser-semantic';
import { BrowserOutputStore } from '@gitspace/runtime-machine/browser-output';
import { BrowserServicePolicy, BrowserServicePaused, type BrowserWorkspaceServiceHostname } from '@gitspace/runtime-machine/browser-service-policy';
import type { BrowserChannel } from './browser-cdp.js';
import { browserOriginMatches } from '@gitspace/protocol-environment';
import { performBrowserPower } from './browser-powers.js';
import type { ListedDownload } from './browser-downloads.js';
import type { WorkspaceDrive } from './workspace-drive.js';

/** Management actions from the Browser tab on your Chrome's workspace group: Stop, Close tab, Focus in Chrome, Take over,
 * Resume agent and Show on page. */
const CONTROLS: Record<string, true | undefined> = { stop: true, closeTab: true, focusTab: true, takeOver: true, resume: true, commentShow: true };
/** `person`: the test person whose window a cloud tab is in, `window` its browser context. */
type Tab = BrowserSemanticTab & { grant: RuntimeAccountBrowserGrant; channel: BrowserChannel; sessionId: string; stale: boolean; person?: string; window?: string; servicePolicy?: BrowserServicePolicy; unsubscribeServices?: () => void; unsubscribe(): void };
export type AccountBrowserTransport = {
  open(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal): Promise<{ channel: BrowserChannel; targetId: string }>;
  tabs(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal): Promise<unknown>;
  preview(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal): Promise<{ image: string | null; reason: string | null }>;
  /** `captureStart` / `captureStop` on your Chrome (docs/APERTURE-DESIGN.md §11). */
  capture(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal): Promise<RuntimeBrowserCapture>;
  revoke(groupId: string, pairingId: string): Promise<void>;
  /** Stop, Close tab, Focus in Chrome, Take over and Resume agent from the Browser tab (`stop`, `closeTab`, `focusTab`,
   * `takeOver`, `resume`) on your Chrome. */
  control(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal): Promise<Record<string, never>>;
  /** Share links (docs/APERTURE-DESIGN.md §8), kept by the relay for the workspace that signed: its shares, live and
   * recently ended; a share of a tab in its group on this Chrome; ending one of its shares; connecting a pasted share's
   * tab to its group on the share's Chrome (`needsGroup` names that Chrome while the workspace has no live group there). */
  shares(projectId: string, workspaceId: string): Promise<RuntimeBrowserShare[]>;
  shareCreate(input: { projectId: string; workspaceId: string; groupId: string; targetId: string; comment: boolean; expiresInMinutes: (typeof BROWSER_SHARE_EXPIRIES_MINUTES)[number] }): Promise<RuntimeBrowserShare>;
  shareRevoke(projectId: string, workspaceId: string, shareId: string): Promise<RuntimeBrowserShare>;
  shareConnect(input: { projectId: string; workspaceId: string; shareId: string; secret: string; groupId?: string }): Promise<{ connected: RuntimeBrowserConnectedTab } | { needsGroup: { pairingId: string } }>;
};
/** How a cloud tab reaches its workspace's hosted services. `urlPattern` narrows interception to hosted names;
 * `admit` gives the browser (its browser context `window`) its own session for one of the workspace's hostnames, after
 * which the request goes to the network like any page's, so responses stream and WebSockets open. `signIn`: whether a URL
 * is one of the workspace's pretend sign-ins, which lead back to its services. */
export type AccountBrowserServices = { urlPattern: string; hostname(hostname: string): boolean; workspace: BrowserWorkspaceServiceHostname; admit(hostname: string, window?: string): Promise<void>; signIn?(url: string): boolean };
/** How long a reload's announcement waits for its document request after Chrome answers `Page.reload`. */
const RELOAD_ANNOUNCED_MS = 10_000;
/** Sends a navigation of a tab announced to its service policy, so its own document request is the explicit one:
 * `Page.navigate` to `url` on `frameId` (the root frame when omitted), or with no `url` `Page.reload`. Chrome may answer
 * `Page.reload` before the reload's document request starts, so a reload's announcement holds until that request is
 * seen, at most `RELOAD_ANNOUNCED_MS`. A tab with no policy just sends. */
async function announced<T>(policy: BrowserServicePolicy | undefined, url: string | undefined, frameId: string | undefined, send: () => Promise<T>): Promise<T> {
  if (!policy) return send();
  const navigation = policy.beginNavigation(url, frameId);
  try {
    const result = await send();
    if (url === undefined) {
      const expired = Promise.withResolvers<void>(), timer = setTimeout(expired.resolve, RELOAD_ANNOUNCED_MS);
      try { await Promise.race([navigation.observed, expired.promise]); } finally { clearTimeout(timer); }
    }
    return result;
  } finally { navigation.end(); }
}
export class AccountBrowserRuntime {
  private tabs = new Map<string, Tab>();
  private groups = new Map<string, RuntimeAccountBrowserGrant>();
  private queues = new Map<string, Promise<void>>();
  private outputs = new BrowserOutputStore();
  private cloud = new Map<string, Promise<BrowserChannel>>();
  /** `cloud` opens this workspace's view of its cloud browser (a client of the browser session object);
   * `window`: the browser context of a test person's window there (`browser-windows.ts`);
   * `drive`: the workspace's drive, where debug files go (`browser-powers.ts`); `downloads`: what a single step's result
   * lists of the downloads single steps started on its browser (`StepDownloads.report`). */
  constructor(private readonly options: { storage: { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<void>; delete(key: string): Promise<boolean> }; cloud?: (signal: AbortSignal) => Promise<BrowserChannel>; window?: (person: string) => Promise<string>; relay?: AccountBrowserTransport; services?: AccountBrowserServices; drive?: (workspace: { projectId: string; workspaceId: string }) => Pick<WorkspaceDrive, 'write' | 'address'>; downloads?: (scope: RuntimeAccountBrowserAuthorizationBody['scope']) => Promise<ListedDownload[]> }) {}
  async execute(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal): Promise<RuntimeToolResult> {
    const { body } = authorization;
    // Stop never waits behind the step it stops, nor Close tab and Focus in Chrome behind the workspace's step.
    if (body.command.type === 'manage' && CONTROLS[body.command.action]) return this.perform(authorization, signal);
    const scope = JSON.stringify([body.scope.projectId, body.scope.workspaceId]);
    const predecessor = this.queues.get(scope) ?? Promise.resolve();
    const operation = predecessor.catch(() => {}).then(() => this.step(authorization, signal));
    const settled = operation.then(() => {}, () => {}); this.queues.set(scope, settled);
    try { return await operation; } finally { if (this.queues.get(scope) === settled) this.queues.delete(scope); }
  }
  /** One operation; a single step's result ends with the downloads single steps started on its browser, when there
   * are any (`{"downloads":[…]}`, after waiting for those begun and never listed to settle). */
  private async step(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal): Promise<RuntimeToolResult> {
    const result = await this.perform(authorization, signal);
    const { command, scope } = authorization.body;
    if (command.type !== 'execute' || !this.options.downloads) return result;
    const downloads = await this.options.downloads(scope);
    return downloads.length ? { ...result, content: [...result.content, { type: 'text', text: JSON.stringify({ downloads }) }] } : result;
  }
  /** Keeps a group's grant and its workspace index, so the browser's reports reach the workspace and status finds it.
   * A single step records it here; a script on your Chrome records it when the relay begins the run. A renewal may move
   * the expiry, the approved origins and the group's name; the workspace, browser and source make it the same group,
   * so anything else under the same id is refused. */
  async recordGroup(scope: { projectId: string; workspaceId: string }, grant: RuntimeAccountBrowserGrant): Promise<void> {
    if (await this.options.storage.get(`browser.account.revoked:${grant.groupId}`)) throw new Error('Browser group revoked');
    if (Date.parse(grant.expiresAt) <= Date.now()) throw new Error('Browser group expired');
    const stored = await this.options.storage.get(`browser.account.group:${grant.groupId}`);
    const previous = stored ? RuntimeAccountBrowserGroupRowSchema.parse(stored) : this.groups.get(grant.groupId);
    const same = (value: RuntimeAccountBrowserGrant) => canonicalBrowserAuthorization({ projectId: value.projectId, workspaceId: value.workspaceId, placement: value.placement, source: value.source });
    if (previous && same(previous) !== same(grant)) throw new Error('Browser group grant changed');
    this.groups.set(grant.groupId, grant);
    await this.options.storage.put(`browser.account.group:${grant.groupId}`, grant);
    const indexKey = `browser.account.groups:${scope.projectId}:${scope.workspaceId}`;
    const ids = z.array(z.string().uuid()).parse(await this.options.storage.get(indexKey) ?? []);
    if (!ids.includes(grant.groupId)) await this.options.storage.put(indexKey, [...ids, grant.groupId]);
  }
  /** You took a tab over or handed it back (docs/APERTURE-DESIGN.md §7.2): its earlier refs no longer apply, so an `act`
   * on one of them asks the agent to observe again. */
  invalidate(targetId: string): void {
    const tab = this.tabs.get(targetId);
    if (!tab) return;
    tab.document++;
    tab.refs.clear();
  }
  /** A script's navigation of a cloud tab a single step opened, announced to that tab's service policy as a single
   * step's is: `Page.navigate` to `url` on `frameId`, or `Page.reload` with no `url`. Any other page's navigation, a
   * page the script made itself included, is just sent. */
  announceNavigation<T>(navigation: { targetId: string; url: string | undefined; frameId: string | undefined }, send: () => Promise<T>): Promise<T> {
    return announced(this.tabs.get(navigation.targetId)?.servicePolicy, navigation.url, navigation.frameId, send);
  }
  private async perform(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal): Promise<RuntimeToolResult> {
    const { body } = authorization, { command, scope } = body;
    signal.throwIfAborted();
    // Tabs whose group expired go before the next operation; no timer keeps the host object awake for them. A cloud
    // tab closes; a tab in your Chrome stays open in its group and is only let go.
    for (const tab of [...this.tabs.values()]) {
      if (Date.parse(tab.grant.expiresAt) > Date.now()) continue;
      if (tab.grant.source === 'relay') { tab.unsubscribe(); this.tabs.delete(tab.targetId); continue; }
      await this.closeTab(tab).catch(() => { tab.unsubscribe(); this.tabs.delete(tab.targetId); });
    }
    if (Date.parse(body.expiresAt) <= Date.now()) throw new Error('Browser authorization expired');
    if (scope.placement.kind === 'account-relay' && scope.conversationKind !== 'main') throw new Error('Logged-in Chrome relay is main-agent-only');
    const claim = `browser.account.claim:${scope.projectId}:${scope.workspaceId}:${scope.attemptId}`;
    if (await this.options.storage.get(claim)) throw new Error('Browser authorization already consumed');
    await this.options.storage.put(claim, body.expiresAt);
    const result = (content: RuntimeToolResult['content']): RuntimeToolResult => ({ status: 'completed', requestId: scope.requestId, attemptId: scope.attemptId, content });
    const json = (value: unknown) => result([{ type: 'text', text: JSON.stringify(value) }]);
    if (command.type === 'manage') {
      if (command.action === 'artifact') return json(this.outputs.read(JSON.stringify([scope.projectId, scope.workspaceId]), command.artifactId ?? '', command.offset, command.limit));
      if (command.action === 'status') {
        const ids = z.array(z.string().uuid()).parse(await this.options.storage.get(`browser.account.groups:${scope.projectId}:${scope.workspaceId}`) ?? []);
        const groups = [];
        for (const groupId of ids) {
          const stored = await this.options.storage.get(`browser.account.group:${groupId}`);
          if (!stored || await this.options.storage.get(`browser.account.revoked:${groupId}`)) continue;
          const grant = RuntimeAccountBrowserGroupRowSchema.parse(stored);
          if (canonicalBrowserAuthorization(grant.placement) !== canonicalBrowserAuthorization(scope.placement)) continue;
          groups.push({ ...grant, state: Date.parse(grant.expiresAt) <= Date.now() ? 'expired' : [...this.tabs.values()].some(tab => tab.grant.groupId === groupId && tab.stale) ? 'fenced' : 'active' });
        }
        return json({ groups, records: [] });
      }
      // A new share names its group; listing, ending and connecting shares are the signing workspace's own, whichever
      // of the account's Chromes carried them.
      if (command.action === 'shares' || command.action === 'shareRevoke' || command.action === 'shareConnect') {
        const relay = this.options.relay;
        if (!relay) throw new Error('Account browser relay unavailable');
        if (command.action === 'shares') return json(await relay.shares(scope.projectId, scope.workspaceId));
        if (!command.shareId) throw new Error('Name the share');
        if (command.action === 'shareRevoke') return json(await relay.shareRevoke(scope.projectId, scope.workspaceId, command.shareId));
        if (!command.secret) throw new Error('Connecting a share takes the secret of its link');
        return json(await relay.shareConnect({ projectId: scope.projectId, workspaceId: scope.workspaceId, shareId: command.shareId, secret: command.secret, ...(command.groupId ? { groupId: command.groupId } : {}) }));
      }
      const recording = command.action === 'captureStart' || command.action === 'captureStop', control = CONTROLS[command.action] === true;
      if ((command.action !== 'revoke' && command.action !== 'preview' && command.action !== 'shareCreate' && !recording && !control) || !command.groupId) throw new Error('Account browser recovery requires revoking the exact group');
      const stored = await this.options.storage.get(`browser.account.group:${command.groupId}`);
      const grant = stored ? RuntimeAccountBrowserGroupRowSchema.parse(stored) : this.groups.get(command.groupId);
      if (!grant || grant.projectId !== scope.projectId || grant.workspaceId !== scope.workspaceId) throw new Error('Browser group outside workspace');
      // Previews, captures, shares and controls of tabs on your Chrome go to its extension; the cloud browser's previews
      // and captures to the workspace's browser session.
      if (command.action === 'preview' || command.action === 'shareCreate' || recording || control) {
        if (!this.options.relay || canonicalBrowserAuthorization(grant.placement) !== canonicalBrowserAuthorization(scope.placement)) throw new Error('Browser group outside this Chrome');
        if (control) return json(await this.options.relay.control(authorization, signal));
        if (command.action === 'shareCreate') {
          const expiresInMinutes = RuntimeBrowserShareExpirySchema.safeParse(command.expiresInMinutes);
          if (!command.targetId || command.comment === undefined) throw new Error('A share names its tab and whether people may comment');
          if (!expiresInMinutes.success) throw new Error('A share lasts 15 minutes, 1 hour, 8 hours or 24 hours');
          return json(await this.options.relay.shareCreate({ projectId: scope.projectId, workspaceId: scope.workspaceId, groupId: grant.groupId, targetId: command.targetId, comment: command.comment, expiresInMinutes: expiresInMinutes.data }));
        }
        return json(recording ? await this.options.relay.capture(authorization, signal) : await this.options.relay.preview(authorization, signal));
      }
      await this.options.storage.put(`browser.account.revoked:${grant.groupId}`, true);
      for (const tab of [...this.tabs.values()]) if (tab.grant.groupId === grant.groupId) await this.closeTab(tab);
      if (grant.placement.kind === 'account-relay') await this.options.relay?.revoke(grant.groupId, grant.placement.pairingId);
      this.groups.delete(grant.groupId);
      return json({ groups: [], records: [] });
    }
    if (command.type === 'tabs') {
      if (!this.options.relay) throw new Error('Account browser relay unavailable');
      return json(await this.options.relay.tabs(authorization, signal));
    }
    const grant = RuntimeAccountBrowserGrantSchema.parse(command.grant.body), args = command.args;
    await this.recordGroup(scope, grant);
    if (args.action === 'tabs') {
      if (grant.source === 'relay') {
        if (!this.options.relay) throw new Error('Account browser relay unavailable');
        return json(await this.options.relay.tabs(authorization, signal));
      }
      return json(await Promise.all([...this.tabs.values()].filter(tab => tab.grant.groupId === grant.groupId && !tab.stale).map(async tab => {
        const { targetInfo } = z.object({ targetInfo: z.looseObject({}) }).parse(await tab.channel.send('Target.getTargetInfo', { targetId: tab.targetId }));
        return tab.person === undefined ? targetInfo : { ...targetInfo, as: tab.person };
      })));
    }
    // Scripts never reach the tool runtime: the workspace's browser session object runs them, on either browser.
    if (args.action === 'run') throw new Error('Browser scripts run in the workspace’s browser session');
    let tab = args.targetId ? this.tabs.get(args.targetId) : undefined;
    // A tab on your Chrome whose channel the extension ended (a script on it finished, or the Chrome reconnected) is
    // attached again below: the extension checks it is still in the group and on its sites.
    if (tab?.stale && grant.source === 'relay' && tab.grant.groupId === grant.groupId) { tab.unsubscribe(); this.tabs.delete(tab.targetId); tab = undefined; }
    if (tab && (tab.grant.groupId !== grant.groupId || tab.stale)) throw new Error('Browser target stale or outside group');
    if (tab) tab.grant = grant;
    if (args.action === 'open' || !tab && grant.source === 'relay') {
      if (this.tabs.size >= 200) throw new Error('Browser tab capacity reached');
      const as = args.action === 'open' ? args.as : undefined;
      let channel: BrowserChannel, targetId: string, window: string | undefined;
      if (grant.source === 'relay') {
        if (!this.options.relay) throw new Error('Account browser relay unavailable');
        ({ channel, targetId } = await this.options.relay.open(authorization, signal));
      } else {
        if (args.action !== 'open') throw new Error('Browser target unavailable');
        channel = await this.cloudChannel(grant, signal);
        if (as !== undefined) window = await this.options.window?.(as);
        targetId = z.object({ targetId: z.string() }).parse(await channel.send('Target.createTarget', { url: 'about:blank', background: true, ...(window === undefined ? {} : { browserContextId: window }) })).targetId;
      }
      const { sessionId } = z.object({ sessionId: z.string() }).parse(await channel.send('Target.attachToTarget', { targetId, flatten: true }));
      const opened: Tab = { grant, channel, targetId, sessionId, refs: new Map(), document: 0, stale: false, unsubscribe: () => {}, ...(as === undefined ? {} : { person: as, window }) };
      opened.unsubscribe = channel.subscribe(event => {
        if (event.method === 'disconnected') opened.stale = true;
        if (event.sessionId !== opened.sessionId) return;
        if (event.method === 'DOM.documentUpdated' || event.method === 'Page.frameNavigated') { opened.document++; opened.refs.clear(); }
      });
      this.tabs.set(targetId, opened); tab = opened;
      await channel.send('Page.enable', {}, sessionId); await channel.send('DOM.enable', {}, sessionId);
      if (grant.source === 'headless') await this.interceptServices(opened);
      if (args.action === 'open' && args.url && grant.source === 'headless') await announced(opened.servicePolicy, args.url, undefined, () => channel.send('Page.navigate', { url: args.url }, sessionId));
      if (args.action === 'open') return json({ groupId: grant.groupId, targetId, source: grant.source, expiresAt: grant.expiresAt });
    } else if (grant.source === 'relay' && this.options.relay) await this.options.relay.open(authorization, signal);
    if (!tab || tab.stale) throw new Error('Browser target stale or unavailable');
    const active = tab;
    // Debug and storage steps (`browser-powers.ts`), on the tab's own session, for both browsers.
    if (args.action === 'debug' || args.action === 'storage') {
      return result(await performBrowserPower({ grant, args, signal, drive: this.options.drive?.({ projectId: scope.projectId, workspaceId: scope.workspaceId }), tab: {
        send: async (method, params) => { if (active.stale) throw new Error('Browser disconnected'); return active.channel.send(method, params, active.sessionId); },
        subscribe: listener => active.channel.subscribe(event => { if (event.sessionId === active.sessionId) listener(event); }),
      } }));
    }
    const frame = z.object({ frameTree: z.object({ frame: z.object({ id: z.string(), url: z.string() }) }) }).parse(await active.channel.send('Page.getFrameTree', {}, active.sessionId)).frameTree.frame;
    const effect = ['act', 'evaluate', 'navigate'].includes(args.action);
    try {
      const content = await performBrowserAction({ tab: active, args, frame, signal, send: async (method, params) => {
        signal.throwIfAborted(); if (active.stale || Date.parse(active.grant.expiresAt) <= Date.now()) throw new Error('Browser disconnected or expired');
        const send = () => active.channel.send(method, params, active.sessionId);
        return method === 'Page.navigate' && typeof params?.url === 'string' ? announced(active.servicePolicy, params.url, undefined, send) : send();
      }, close: () => this.closeTab(active), allows: url => grant.source === 'headless' || url === 'about:blank' || grant.origins.some(origin => browserOriginMatches(origin, new URL(url).hostname)), artifact: text => this.outputs.put(JSON.stringify([scope.projectId, scope.workspaceId]), text, scope.placement.accountId), selectAllModifier: 2 });
      return result(content);
    } catch (error) {
      if (!effect) throw error;
      // The page may or may not have changed; the agent is told so and decides, nothing is locked.
      active.refs.clear();
      throw new Error(`Browser ${args.action} outcome unknown: ${error instanceof Error ? error.message : String(error)}. Observe the page before repeating it.`);
    }
  }
  private async closeTab(tab: Tab) {
    tab.stale = true; tab.refs.clear();
    tab.unsubscribeServices?.();
    await tab.channel.send('Target.closeTarget', { targetId: tab.targetId });
    tab.unsubscribe(); this.tabs.delete(tab.targetId);
    if (tab.grant.source === 'headless' && ![...this.tabs.values()].some(other => other.channel === tab.channel)) {
      await tab.channel.send('Browser.close'); await tab.channel.close();
      this.cloud.delete(JSON.stringify([tab.grant.projectId, tab.grant.workspaceId]));
    }
  }
  private cloudChannel(grant: RuntimeAccountBrowserGrant, signal: AbortSignal) {
    const key = JSON.stringify([grant.projectId, grant.workspaceId]);
    let current = this.cloud.get(key);
    if (!current) {
      if (!this.options.cloud) throw new Error('Cloud browser unavailable');
      current = this.options.cloud(signal); this.cloud.set(key, current);
      void current.catch(() => { if (this.cloud.get(key) === current) this.cloud.delete(key); });
    }
    return current;
  }
  private async interceptServices(tab: Tab) {
    const services = this.options.services;
    if (!services) return;
    const policy = new BrowserServicePolicy(hostname => services.workspace(hostname, tab.grant), services.signIn);
    tab.servicePolicy = policy;
    tab.unsubscribeServices = tab.channel.subscribe(event => {
      policy.observe(event, tab.sessionId);
      if (event.sessionId !== tab.sessionId || event.method !== 'Fetch.requestPaused') return;
      const paused = BrowserServicePaused.safeParse(event.params);
      if (!paused.success) { tab.stale = true; return; }
      const { requestId, request } = paused.data;
      void (async () => {
        const { hostname } = new URL(request.url);
        if (services.hostname(hostname)) {
          if (!await policy.allows(paused.data)) { await tab.channel.send('Fetch.failRequest', { requestId, errorReason: 'AccessDenied' }, tab.sessionId); return; }
          await services.admit(hostname, tab.window);
        }
        await tab.channel.send('Fetch.continueRequest', { requestId }, tab.sessionId);
      })().catch(async () => { tab.stale = true; try { await tab.channel.send('Fetch.failRequest', { requestId, errorReason: 'AccessDenied' }, tab.sessionId); } catch {} });
    });
    policy.initialize(await tab.channel.send('Page.getFrameTree', {}, tab.sessionId));
    await tab.channel.send('Network.enable', {}, tab.sessionId);
    await tab.channel.send('Fetch.enable', { patterns: [{ urlPattern: services.urlPattern, requestStage: 'Request' }] }, tab.sessionId);
  }
}
