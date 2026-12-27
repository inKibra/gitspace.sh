import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, readFile, readdir, realpath, rm, open, stat, type FileHandle } from 'node:fs/promises';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { Browser, detectBrowserPlatform, getInstalledBrowsers, install, resolveBuildId } from '@puppeteer/browsers';
import { commandSandbox, confinedCommand, isBehind, ProcessSupervisor, DaemonStartSpecSchema, DaemonSpecSchema, ProcessIdentitySchema, processIdentity, sameProcess, type BoundaryStrength, type ContainedFiles } from '@gitspace/supervisor';
import { RuntimeBrowserArgumentsSchema, RuntimeBrowserGrantSchema, canonicalJson, type RuntimeBrowserAuthorization, type RuntimeBrowserAuthorizationBody, type RuntimeBrowserGrant, type RuntimeBrowserSignedGrant, type RuntimeBrowserPreparation, type RuntimeBrowserPreview, type RuntimeToolDispatch } from '@gitspace/protocol-runtime';
import { z } from 'zod';
import { browserOriginMatches } from '@gitspace/protocol-environment';
import { MACHINE_TMP, temporaryFiles } from './checkout-path.js';
import type { ExecutorContent } from './tools.js';
import type { LocalAttachment } from './journal.js';
import { BrowserEffectUncertain } from './browser-cdp.js';
import { BrowserConnection, CdpEvent } from './browser-cdp.js';
import type { RuntimeBrowserRelay, RuntimeBrowserRelayChannel } from './browser-relay-transport.js';
import { BrowserOutputStore, boundedText } from './browser-output.js';
import { onActivePage, performBrowserAction } from './browser-semantic.js';
import { attachBrowserServiceForward, type BrowserServiceAccess } from './browser-service-forward.js';
import { BrowserServicePolicy } from './browser-service-policy.js';
import { CAPTURE_SCREENCAST, ScreencastRecorder } from './browser-screencast.js';

const ManagedRecord = z.object({ owner: z.string(), projectId: z.string(), workspaceId: z.string(), profile: z.string(), spec: DaemonStartSpecSchema, identity: ProcessIdentitySchema.optional() });
const supervisors = new Map<string, Promise<ProcessSupervisor>>();
type ManagedRecord = z.infer<typeof ManagedRecord>;
const TargetInfo = z.object({ targetInfo: z.object({ targetId: z.string(), type: z.literal('page'), title: z.string(), url: z.string() }) });
const FrameTree = z.object({ frameTree: z.object({ frame: z.object({ id: z.string(), url: z.string() }) }) });
const PageTargets = z.object({ targetInfos: z.array(z.object({ targetId: z.string(), type: z.string(), url: z.string(), title: z.string() })) });
const LayoutMetrics = z.object({ cssVisualViewport: z.object({ pageX: z.number(), pageY: z.number(), clientWidth: z.number().positive(), clientHeight: z.number().positive() }) });
/** Previews are at most this wide, small enough to refresh often. */
const PREVIEW_WIDTH = 480;
/** A capture of a headless tab is recorded into a folder of its own in the workspace's temporary folder (`files`), from
 * where the workspace moves it into its drive (`drive_transfer`). The folder goes an hour after the capture stopped. */
const CAPTURE_KEEP_MS = 60 * 60_000;
const ScreencastFrameEvent = z.object({ method: z.literal('Page.screencastFrame'), sessionId: z.string(), params: z.unknown() });
/** A stopped capture as the workspace collects it: its frames and the files holding them on this machine. */
type CaptureResult = { endedAt: string; count: number; width: number; height: number; reason: string | null; files: Record<string, string> };
type Capture = { projectId: string; workspaceId: string; tab: Tab; files: ContainedFiles; directory: string; file: FileHandle; recorder: ScreencastRecorder; unsubscribe(): void; stopping?: Promise<CaptureResult> };
type Tab = { grant: RuntimeBrowserGrant; scope: string; channel: RuntimeBrowserRelayChannel; targetId: string; sessionId: string; refs: Map<string, number>; document: number; stale: boolean; reason?: string; timer: NodeJS.Timeout; unsubscribe: () => void; closeServices?: () => Promise<void>; servicePolicy?: BrowserServicePolicy; profileKey?: string };
/** `strength`: of the boundary the browser was started in; null in none. */
type Profile = { connection: BrowserConnection; record: ManagedRecord; path: string; tabs: number; strength: BoundaryStrength | null };
type Recovery = { id: string; projectId: string; workspaceId: string; state: 'uncertain' | 'fenced' | 'stopped'; reason: string; path: string; record?: ManagedRecord; expiresAt?: string; targetId?: string; groupId?: string; source?: string };
export type MachineBrowserOptions = { directory: string; executablePath?: string; relay?: RuntimeBrowserRelay; enabled: boolean; services?: BrowserServiceAccess; grantMilliseconds?: number; verifyAuthorization?: (authorization: RuntimeBrowserAuthorization, dispatch: RuntimeToolDispatch) => Promise<RuntimeBrowserAuthorizationBody> };
async function durableWrite(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await open(path, 'w', 0o600);
  try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
}
function navigation(value: string) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) && value !== 'about:blank') throw new Error('Browser navigation supports only HTTP, HTTPS or about:blank');
  return { url: value, origin: url.origin };
}
export class MachineBrowser {
  private tabs = new Map<string, Tab>();
  private groups = new Map<string, { grant: RuntimeBrowserGrant; signature: string; scope: string }>();
  private profiles = new Map<string, Profile>();
  private queues = new Map<string, Promise<void>>();
  private records = new Map<string, Recovery>();
  private outputs = new BrowserOutputStore();
  private used = new Map<string, number>();
  private captures = new Map<string, Capture>();
  private closed = false;
  private recovery?: Promise<void>;
  constructor(private readonly options: MachineBrowserOptions) {}
  private supervisor(): Promise<ProcessSupervisor> {
    const directory = resolve(this.options.directory, 'supervisor');
    let supervisor = supervisors.get(directory);
    if (!supervisor) {
      supervisor = (async () => { const instance = new ProcessSupervisor(directory); await instance.recover(); return instance; })();
      supervisors.set(directory, supervisor);
    }
    return supervisor;
  }
  private scope(dispatch: RuntimeToolDispatch) { return JSON.stringify([dispatch.projectId, dispatch.workspaceId, dispatch.machineId, dispatch.attachmentId, dispatch.generation]); }
  private profileKey(dispatch: RuntimeToolDispatch) { return createHash('sha256').update(JSON.stringify([dispatch.projectId, dispatch.workspaceId])).digest('hex'); }
  private async serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key), gate = Promise.withResolvers<void>();
    this.queues.set(key, gate.promise);
    await previous;
    try { return await work(); } finally { gate.resolve(); if (this.queues.get(key) === gate.promise) this.queues.delete(key); }
  }
  private async stopManaged(record: ManagedRecord, path: string) {
    const rel = relative(resolve(this.options.directory, 'profiles'), resolve(record.profile));
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new BrowserEffectUncertain('Managed profile identity invalid');
    const client = await this.supervisor();
    const listed = await client.request({ op: 'list' });
    if (listed.op !== 'list') throw new BrowserEffectUncertain('Supervisor inventory unavailable');
    if (!listed.daemons.some(daemon => daemon.name === record.spec.name)) {
      if (record.identity && await sameProcess(record.identity)) throw new BrowserEffectUncertain('Unknown supervisor launch still has a live process');
      await rm(path, { force: true });
      return;
    }
    const described = await client.request({ op: 'describe', name: record.spec.name });
    if (described.op !== 'describe' || described.daemon.owner !== record.owner || canonicalJson(described.spec) !== canonicalJson(DaemonSpecSchema.parse({ ...record.spec, visibility: 'private', envNames: Object.keys(record.spec.env) }))) throw new BrowserEffectUncertain('Managed browser supervisor identity differs from launch record');
    if (!['exited', 'failed'].includes(described.daemon.state) && record.identity && await sameProcess(record.identity)) {
      // Chrome flushes its profile on Browser.close. Terminating the process
      // directly can lose recently written persistent cookies and preferences.
      let connection: BrowserConnection | undefined;
      try {
        connection = [...this.profiles.values()].find(profile => profile.record.spec.name === record.spec.name)?.connection ?? new BrowserConnection(client.privatePipe(record.spec.name));
        try { await connection.send('Browser.close'); } catch { /* EOF can precede the close response; still allow the profile flush to finish. */ }
        await client.request({ op: 'wait', name: record.spec.name, for: 'exit', timeoutMs: 5000 });
      } catch {
        // The verified supervisor remains the termination authority when Chrome
        // is unreachable; it must still prove process exit below.
      } finally { await connection?.close(); }
    }
    const stopped = await client.request({ op: 'stop', name: record.spec.name, timeoutMs: 5000 });
    const confirmed = await client.request({ op: 'describe', name: record.spec.name });
    if (stopped.op !== 'stop' || confirmed.op !== 'describe' || stopped.daemon.id !== described.daemon.id || confirmed.daemon.id !== described.daemon.id || !['exited', 'failed'].includes(confirmed.daemon.state) || confirmed.daemon.pid !== null) throw new BrowserEffectUncertain('Managed browser cleanup unconfirmed');
    await rm(path, { force: true });
  }
  /** Individual uncertain records remain visible; one broken record never blocks startup. */
  recover(): Promise<void> {
    this.recovery ??= (async () => {
      await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
      await chmod(this.options.directory, 0o700);
      await this.supervisor();
      const claims = join(this.options.directory, 'authorizations');
      await mkdir(claims, { recursive: true, mode: 0o700 });
      for (const name of (await readdir(claims)).slice(0, 10000)) {
        const path = join(claims, name);
        if (!/^[0-9a-f]{64}$/.test(name) || (await stat(path)).size > 32) continue;
        const expires = Number(await readFile(path, 'utf8'));
        if (Number.isFinite(expires) && expires <= Date.now()) await rm(path, { force: true });
        else this.used.set(name, Number.isFinite(expires) ? expires : Number.POSITIVE_INFINITY);
      }
      const directory = join(this.options.directory, 'launches');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await Promise.all((await readdir(directory)).slice(0, 200).map(async name => {
        const entry: Recovery = { id: name, projectId: 'unknown', workspaceId: 'unknown', state: 'uncertain', reason: 'Unrecognized launch record', path: join(directory, name) };
        this.records.set(name, entry);
        try {
          if (!/^browser-[0-9a-f-]+\.json$/.test(name) || (await stat(entry.path)).size > 65_536) throw new Error('Invalid launch record');
          const raw: unknown = JSON.parse(await readFile(entry.path, 'utf8'));
          const placement = z.object({ projectId: z.string().min(1).max(256), workspaceId: z.string().min(1).max(256) }).safeParse(raw);
          if (placement.success) { entry.projectId = placement.data.projectId; entry.workspaceId = placement.data.workspaceId; }
          entry.record = ManagedRecord.parse(raw);
          if (`${entry.record.spec.name}.json` !== name) throw new Error('Launch record identity changed');
          void this.stopManaged(entry.record, entry.path).then(() => { this.records.delete(name); }, error => { entry.reason = boundedText(error instanceof Error ? error.message : 'Recovery failed', 1024); });
        } catch (error) {
          entry.record = undefined;
          entry.reason = boundedText(error instanceof Error ? error.message : 'Recovery failed', 1024);
          try {
            if (await (await this.supervisor()).privateScopeAbsent(entry.projectId === 'unknown' || entry.workspaceId === 'unknown' ? undefined : `runtime:${entry.projectId}:${entry.workspaceId}`)) { entry.state = 'stopped'; entry.reason = 'Private supervisor proves no live managed browser for this scope'; }
          } catch { /* Unavailable or corrupt registry is not proof of absence. */ }
        }
      }));
      const fences = join(this.options.directory, 'fences');
      await mkdir(fences, { recursive: true, mode: 0o700 });
      for (const name of (await readdir(fences)).slice(0, 200)) {
        const path = join(fences, name);
        try {
          if ((await stat(path)).size > 16_384) continue;
          const value = z.object({ id: z.string(), projectId: z.string(), workspaceId: z.string(), targetId: z.string(), groupId: z.string(), expiresAt: z.string(), source: z.string().optional() }).parse(JSON.parse(await readFile(path, 'utf8')));
          // This machine's own browser ended with the process, its tabs with it, and the call's answer said that it may
          // have happened: nothing is left to protect. A person's Chrome still has the page.
          if (value.source !== 'relay' || Date.parse(value.expiresAt) <= Date.now()) { await rm(path, { force: true }); continue; }
          this.records.set(value.id, { ...value, path, state: 'fenced', reason: 'Browser effect outcome requires human reconciliation' });
        } catch { this.records.set(name, { id: name, path, projectId: 'unknown', workspaceId: 'unknown', state: 'uncertain', reason: 'Invalid browser fence record' }); }
      }
    })().catch(error => { this.records.set('recovery', { id: 'recovery', projectId: 'unknown', workspaceId: 'unknown', state: 'uncertain', reason: boundedText(String(error), 1024), path: '' }); });
    return this.recovery;
  }
  private async executable() {
    if (this.options.executablePath) return this.options.executablePath;
    const cacheDir = join(this.options.directory, 'chromium'), platform = detectBrowserPlatform();
    if (!platform) throw new Error('Managed Chromium unsupported');
    const installed = (await getInstalledBrowsers({ cacheDir })).find(item => item.browser === Browser.CHROME && item.platform === platform);
    return installed?.executablePath ?? (await install({ browser: Browser.CHROME, platform, buildId: await resolveBuildId(Browser.CHROME, platform, 'stable'), cacheDir })).executablePath;
  }
  private async profile(dispatch: RuntimeToolDispatch, checkout: string, signal: AbortSignal) {
    const key = this.profileKey(dispatch), existing = this.profiles.get(key);
    if (existing) return existing;
    if ([...this.records.values()].some(item => (item.projectId === 'unknown' || item.projectId === dispatch.projectId) && (item.workspaceId === 'unknown' || item.workspaceId === dispatch.workspaceId) && item.state === 'uncertain')) throw new Error('Workspace browser profile requires recovery');
    const profile = join(this.options.directory, 'profiles', key), name = `browser-${randomUUID()}`, strength = commandSandbox()?.strength ?? null;
    await mkdir(profile, { recursive: true, mode: 0o700 });
    await chmod(profile, 0o700);
    const executable = await this.executable();
    // In its workspace's boundary, with its own profile: a page can be a file, and it reads the workspace's alone. A
    // `partial` boundary has no /dev/shm, which other workspaces' programs share, so its shared memory is in its folder.
    const [application = executable, ...args] = await confinedCommand(checkout, [executable, '--headless=new', '--remote-debugging-pipe', '--disable-dev-shm-usage', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', 'about:blank'], {
      extra: [{ kind: 'write', path: await realpath(profile) }, { kind: 'read', path: dirname(await realpath(executable)) }],
    });
    const record = ManagedRecord.parse({ owner: `runtime:${dispatch.projectId}:${dispatch.workspaceId}`, projectId: dispatch.projectId, workspaceId: dispatch.workspaceId, profile, spec: { name, application, args, cwd: profile, env: { ...await commandSandbox()?.environment(checkout) }, pty: false, visibility: 'private', persist: true, detached: false, restart: 'no' } });
    const path = join(this.options.directory, 'launches', `${name}.json`);
    await durableWrite(path, record);
    try {
      const supervisor = await this.supervisor();
      const started = await supervisor.startPrivatePipe({ op: 'start', owner: record.owner, spec: record.spec });
      if (started.op !== 'start' || !started.daemon.pid) throw new BrowserEffectUncertain('Browser launch identity unavailable');
      const identity = await processIdentity(started.daemon.pid);
      if (!identity) throw new BrowserEffectUncertain('Browser launch process identity unavailable');
      record.identity = identity;
      await durableWrite(path, record);
      signal.throwIfAborted();
      const connection = new BrowserConnection(supervisor.privatePipe(name));
      await connection.send('Browser.getVersion');
      const result: Profile = { connection, record, path, tabs: 0, strength };
      this.profiles.set(key, result); return result;
    } catch (error) {
      try { await this.stopManaged(record, path); } catch (cleanup) { this.records.set(name, { id: name, projectId: dispatch.projectId, workspaceId: dispatch.workspaceId, state: 'uncertain', reason: boundedText(String(cleanup), 1024), record, path }); }
      throw error;
    }
  }
  /** Ends the browsers started in less of a boundary than `wanted`. Their next use starts one inside, with the profile. */
  async endBehind(wanted: BoundaryStrength): Promise<void> {
    for (const [key, { strength }] of [...this.profiles]) if (isBehind(strength, wanted)) await this.serial(key, async () => {
      const profile = this.profiles.get(key);
      if (!profile) return;
      for (const tab of [...this.tabs.values()]) {
        if (tab.profileKey !== key) continue;
        tab.stale = true; tab.refs.clear(); clearTimeout(tab.timer); tab.unsubscribe();
        await tab.closeServices?.();
        this.tabs.delete(tab.targetId);
      }
      await this.stopManaged(profile.record, profile.path);
      await profile.connection.close();
      this.profiles.delete(key);
    });
  }
  private async closeTab(tab: Tab, explicit = false) {
    tab.stale = true; tab.refs.clear(); clearTimeout(tab.timer); tab.unsubscribe();
    await tab.closeServices?.();
    this.tabs.delete(tab.targetId);
    if (tab.grant.source === 'relay') {
      try { if (explicit) await tab.channel.send('Target.closeTarget', { targetId: tab.targetId }); }
      finally { await tab.channel.close(); }
    } else {
      await tab.channel.send('Target.closeTarget', { targetId: tab.targetId });
      const profile = tab.profileKey && this.profiles.get(tab.profileKey);
      if (profile) profile.tabs--;
    }
  }
  private async revokeGroup(groupId: string) {
    const group = this.groups.get(groupId);
    if (group) await durableWrite(join(this.options.directory, 'revoked', createHash('sha256').update(group.signature).digest('hex')), { expiresAt: group.grant.expiresAt });
    await Promise.all([...this.tabs.values()].filter(tab => tab.grant.groupId === groupId).map(tab => this.closeTab(tab)));
    if (group?.grant.source === 'relay') await this.options.relay?.revoke(groupId);
    this.groups.delete(groupId);
  }
  private async expireGroup(groupId: string, signature: string) {
    if (this.groups.get(groupId)?.signature === signature) await this.revokeGroup(groupId);
  }
  private allows(grant: RuntimeBrowserGrant, url: string) {
    if (grant.source === 'headless') return true;
    return url === 'about:blank' || grant.origins.some(pattern => browserOriginMatches(pattern, new URL(url).hostname));
  }
  /** Whether a grant is one of the dispatching workspace's headless groups. */
  private ownHeadless(grant: RuntimeBrowserGrant, dispatch: RuntimeToolDispatch) {
    return grant.source === 'headless' && grant.projectId === dispatch.projectId && grant.workspaceId === dispatch.workspaceId;
  }
  async closeAttachment(local: LocalAttachment) {
    const tabs = [...this.tabs.values()].filter(tab => tab.grant.attachmentId === local.attachment.attachmentId && tab.grant.generation === local.attachment.generation);
    for (const tab of tabs) { tab.stale = true; tab.refs.clear(); }
    const keys = new Set(tabs.map(tab => createHash('sha256').update(JSON.stringify([tab.grant.projectId, tab.grant.workspaceId])).digest('hex')));
    await Promise.all([...keys].map(key => this.queues.get(key)));
    const groups = [...this.groups.values()].filter(group => group.grant.attachmentId === local.attachment.attachmentId && group.grant.generation === local.attachment.generation);
    await Promise.all(groups.map(group => this.revokeGroup(group.grant.groupId)));
  }
  async close() {
    this.closed = true; await Promise.all([...this.queues.values()]); await this.recover();
    await Promise.allSettled([...this.groups.keys()].map(groupId => this.revokeGroup(groupId)));
    const outcomes = await Promise.allSettled([...this.profiles.values()].map(async profile => { await this.stopManaged(profile.record, profile.path); await profile.connection.close(); }));
    this.profiles.clear(); this.outputs.clear();
    const failed = outcomes.find(item => item.status === 'rejected'); if (failed?.status === 'rejected') throw failed.reason;
  }
  async execute(dispatch: RuntimeToolDispatch, local: LocalAttachment, signal: AbortSignal): Promise<ExecutorContent> {
    if (!this.options.enabled) throw new Error('Browser execution unavailable on this machine');
    if (!this.options.verifyAuthorization || !dispatch.browserAuthorization) throw new Error('Signed browser authorization required');
    const body = await this.options.verifyAuthorization(dispatch.browserAuthorization, dispatch);
    signal.throwIfAborted(); if (this.closed) throw new Error('Browser manager closed');
    for (const [id, expires] of this.used) if (expires <= Date.now()) this.used.delete(id);
    if (this.used.has(dispatch.attemptId)) throw new Error('Browser authorization already consumed');
    if (this.used.size >= 10_000) throw new Error('Browser authorization capacity reached');
    this.used.set(dispatch.attemptId, Date.parse(body.expiresAt));
    await this.recover();
    const claims = join(this.options.directory, 'authorizations');
    await mkdir(claims, { recursive: true, mode: 0o700 });
    const claimPath = join(claims, createHash('sha256').update(dispatch.attemptId).digest('hex'));
    let claim;
    try { claim = await open(claimPath, 'wx', 0o600); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') throw new Error('Browser authorization already consumed');
      throw error;
    }
    try { await claim.writeFile(String(Date.parse(body.expiresAt))); await claim.sync(); } finally { await claim.close(); }
    setTimeout(() => { void rm(claimPath, { force: true }).catch(() => {}); }, Math.max(1, Date.parse(body.expiresAt) - Date.now())).unref();
    for (const [id, record] of this.records) if (record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) {
      if (record.path) await rm(record.path, { force: true });
      this.records.delete(id);
    }
    return this.serial(this.profileKey(dispatch), async () => {
      if (Date.parse(body.expiresAt) <= Date.now()) throw new Error('Browser authorization expired while queued');
      signal.throwIfAborted();
      const command = body.command;
      if (command.type === 'tabs') {
        if (!this.options.relay) throw new Error('User browser relay unavailable');
        await this.options.relay.authorize(dispatch.browserAuthorization!, signal);
        return [{ type: 'text', text: JSON.stringify(await this.options.relay.tabs(command.groupId, signal)) }];
      }
      const fenced = command.type === 'manage' && command.action === 'reconcile' ? this.records.get(command.recordId ?? '') : undefined;
      const relayCommand = command.type === 'execute' ? command.grant.body.source === 'relay' : command.type === 'prepare' ? command.args.source === 'relay' : command.action === 'revoke' ? this.groups.get(command.groupId ?? '')?.grant.source === 'relay' : fenced?.state === 'fenced' && fenced.source === 'relay';
      if (relayCommand) {
        if (!this.options.relay) throw new Error('User browser relay unavailable');
        await this.options.relay.authorize(dispatch.browserAuthorization!, signal);
      }
      if (command.type === 'manage') return this.manage(dispatch, local.rootPath, command);
      if (command.type === 'prepare') return this.prepare(dispatch, command.args, command.groupId, signal);
      return this.perform(dispatch, local, command.args, command.grant, signal);
    });
  }
  private async prepare(dispatch: RuntimeToolDispatch, args: z.infer<typeof RuntimeBrowserArgumentsSchema>, groupId: string, signal: AbortSignal): Promise<ExecutorContent> {
    if (args.source === 'relay') {
      if (!this.options.relay) throw new Error('User browser relay unavailable');
      await this.options.relay.prepare(args, groupId, signal);
    }
    const grant = RuntimeBrowserGrantSchema.parse({ projectId: dispatch.projectId, workspaceId: dispatch.workspaceId, machineId: dispatch.machineId, attachmentId: dispatch.attachmentId, generation: dispatch.generation, groupId, groupName: dispatch.workspaceId, source: args.source, origins: [], expiresAt: new Date(Date.now() + (this.options.grantMilliseconds ?? 30 * 60_000)).toISOString() });
    const result: RuntimeBrowserPreparation = { ...grant, id: randomUUID(), action: args.action };
    return [{ type: 'text', text: JSON.stringify(result) }];
  }
  private async manage(dispatch: RuntimeToolDispatch, checkout: string, command: Extract<RuntimeBrowserAuthorizationBody['command'], {type:'manage'}>): Promise<ExecutorContent> {
    let result: unknown = { ok: true };
    if (command.action === 'status') {
      result = { groups: [...this.groups.values()].filter(item => item.grant.projectId === dispatch.projectId && item.grant.workspaceId === dispatch.workspaceId).slice(0, 200).map(item => ({ ...item.grant, state: [...this.tabs.values()].some(tab => tab.grant.groupId === item.grant.groupId && tab.stale) ? 'fenced' : 'active' })), records: [...this.records.values()].filter(item => (item.projectId === 'unknown' || item.projectId === dispatch.projectId) && (item.workspaceId === 'unknown' || item.workspaceId === dispatch.workspaceId)).slice(0, 200).map(({ id, projectId, workspaceId, state, reason, expiresAt, groupId }) => ({ id, projectId, workspaceId, state, reason, expiresAt, groupId, actions: state === 'stopped' ? ['discard'] : ['reconcile'] })) };
    } else if (command.action === 'artifact') result = this.outputs.read(JSON.stringify([dispatch.projectId, dispatch.workspaceId]), command.artifactId ?? '', command.offset, command.limit);
    else if (command.action === 'overview') result = await this.overview(dispatch);
    else if (command.action === 'preview') result = await this.preview(dispatch, command.groupId, command.targetId);
    else if (command.action === 'captureStart') result = await this.captureStart(dispatch, checkout, command.groupId, command.targetId, command.captureId);
    else if (command.action === 'captureStop') {
      const capture = this.captures.get(command.captureId ?? '');
      if (!capture || capture.projectId !== dispatch.projectId || capture.workspaceId !== dispatch.workspaceId) throw new Error('This capture is not recording on this machine');
      result = await this.captureStop(command.captureId ?? '');
      this.captures.delete(command.captureId ?? '');
    }
    else if (command.action === 'revoke') {
      const tab = this.groups.get(command.groupId ?? '');
      if (!tab || tab.grant.projectId !== dispatch.projectId || tab.grant.workspaceId !== dispatch.workspaceId) throw new Error('Browser tab outside workspace');
      await this.revokeGroup(tab.grant.groupId);
    } else {
      const record = this.records.get(command.recordId ?? '');
      if (!record || (record.projectId !== 'unknown' && record.projectId !== dispatch.projectId) || (record.workspaceId !== 'unknown' && record.workspaceId !== dispatch.workspaceId)) throw new Error('Browser recovery record outside workspace');
      if (command.action === 'discard') {
        if (!await (await this.supervisor()).privateScopeAbsent(record.projectId === 'unknown' || record.workspaceId === 'unknown' ? undefined : `runtime:${record.projectId}:${record.workspaceId}`)) throw new Error('Managed browser absence is not proven');
        if (record.state !== 'stopped') throw new Error('Reconcile browser process before discarding its recovery record');
        if (record.path) await rm(record.path, { force: true });
        this.records.delete(record.id);
      } else {
        if (record.record) await this.stopManaged(record.record, record.path);
        else if (record.state === 'fenced' && record.groupId) {
          const tab = this.groups.get(record.groupId);
          if (tab) await this.revokeGroup(record.groupId);
          else await this.options.relay?.revoke(record.groupId);
        } else {
          if (!await (await this.supervisor()).privateScopeAbsent(record.projectId === 'unknown' || record.workspaceId === 'unknown' ? undefined : `runtime:${record.projectId}:${record.workspaceId}`)) throw new Error('Managed browser absence is not proven');
        }
        record.state = 'stopped'; record.reason = 'Browser access stopped; original effect was not replayed';
      }
    }
    return [{ type: 'text', text: JSON.stringify(result) }];
  }
  /** The workspace's headless browser for the Inspector's Browser tab: its newest group and the pages its groups
   * opened. It never launches a browser: none running, no pages. */
  private async overview(dispatch: RuntimeToolDispatch): Promise<{ groupId: string | null; tabs: { targetId: string; url: string; title: string }[] }> {
    const newest = [...this.groups.values()].map(item => item.grant).filter(grant => this.ownHeadless(grant, dispatch)).sort((a, b) => Date.parse(b.expiresAt) - Date.parse(a.expiresAt))[0];
    const profile = this.profiles.get(this.profileKey(dispatch));
    if (!profile) return { groupId: newest?.groupId ?? null, tabs: [] };
    const owned = new Set([...this.tabs.values()].filter(tab => !tab.stale && this.ownHeadless(tab.grant, dispatch)).map(tab => tab.targetId));
    const tabs = PageTargets.parse(await profile.connection.send('Target.getTargets')).targetInfos.filter(target => target.type === 'page' && owned.has(target.targetId)).slice(0, 200).map(({ targetId, url, title }) => ({ targetId, url: url.slice(0, 8192), title: title.slice(0, 500) }));
    return { groupId: newest?.groupId ?? null, tabs };
  }
  /** A small JPEG of one of the workspace's headless pages, shown only to its owner. No browser running, the group
   * ended or the tab gone: no image, and why. */
  private async preview(dispatch: RuntimeToolDispatch, groupId: string | undefined, targetId: string | undefined): Promise<RuntimeBrowserPreview> {
    if (!groupId || !targetId) throw new Error('A preview names its group and tab');
    const none = (reason: string): RuntimeBrowserPreview => ({ targetId, capturedAt: new Date().toISOString(), image: null, reason });
    const group = this.groups.get(groupId);
    if (!group) return none('This tab’s group has ended');
    if (!this.ownHeadless(group.grant, dispatch)) throw new Error('Browser group outside workspace');
    if (!this.profiles.has(this.profileKey(dispatch))) return none('The headless browser is not running');
    const tab = this.tabs.get(targetId);
    if (!tab) return none('This tab has closed');
    if (!this.ownHeadless(tab.grant, dispatch)) throw new Error('Browser target outside workspace');
    try {
      const viewport = LayoutMetrics.parse(await tab.channel.send('Page.getLayoutMetrics', {}, tab.sessionId)).cssVisualViewport;
      const clip = { x: viewport.pageX, y: viewport.pageY, width: viewport.clientWidth, height: viewport.clientHeight, scale: Math.min(1, PREVIEW_WIDTH / viewport.clientWidth) };
      const { data } = z.object({ data: z.string() }).parse(await onActivePage(() => tab.channel.send('Page.captureScreenshot', { format: 'jpeg', quality: 50, captureBeyondViewport: false, clip }, tab.sessionId)));
      if (data.length > 600_000) return none('This tab’s preview is too large');
      return { targetId, capturedAt: new Date().toISOString(), image: { mediaType: 'image/jpeg', data }, reason: null };
    } catch {
      return none(tab.stale ? 'This tab has closed' : 'This tab could not be captured');
    }
  }
  /** Starts recording one of the workspace's headless tabs: its screencast frames go into `frames.bin` in the capture's
   * folder as they arrive (docs/APERTURE-DESIGN.md §11). */
  private async captureStart(dispatch: RuntimeToolDispatch, checkout: string, groupId: string | undefined, targetId: string | undefined, captureId: string | undefined): Promise<{ page: { url: string; title: string }; startedAt: string }> {
    if (!groupId || !targetId || !captureId) throw new Error('A capture names its group, tab and capture');
    const group = this.groups.get(groupId);
    if (!group) throw new Error('This tab’s group has ended');
    if (!this.ownHeadless(group.grant, dispatch)) throw new Error('Browser group outside workspace');
    const tab = this.tabs.get(targetId);
    if (!tab || tab.stale || tab.grant.groupId !== groupId) throw new Error('This tab has closed');
    if (this.captures.has(captureId)) throw new Error('This capture is already recording');
    const page = TargetInfo.parse(await tab.channel.send('Target.getTargetInfo', { targetId })).targetInfo;
    const files = await temporaryFiles(checkout, MACHINE_TMP);
    const directory = await files.makeTemporaryFolder(join(files.root, 'gitspace-capture-'));
    const file = await files.open(join(directory, 'frames.bin'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    const startedAt = new Date().toISOString();
    const recorder = new ScreencastRecorder({
      startedAt: Date.parse(startedAt),
      append: async bytes => { await file.write(bytes); },
      ack: frameSessionId => tab.channel.send('Page.screencastFrameAck', { sessionId: frameSessionId }, tab.sessionId),
      limit: reason => { void this.captureStop(captureId, reason).catch(() => {}); },
    });
    const unsubscribe = tab.channel.subscribe(raw => {
      const event = ScreencastFrameEvent.safeParse(raw);
      if (event.success && event.data.sessionId === tab.sessionId) recorder.frame(event.data.params);
    });
    this.captures.set(captureId, { projectId: dispatch.projectId, workspaceId: dispatch.workspaceId, tab, files, directory, file, recorder, unsubscribe });
    setTimeout(() => { void this.captureStop(captureId, 'The capture reached 30 minutes').catch(() => {}); }, 30 * 60_000).unref();
    try { await onActivePage(() => tab.channel.send('Page.startScreencast', CAPTURE_SCREENCAST, tab.sessionId)); }
    catch (error) { await this.captureStop(captureId).catch(() => {}); this.captures.delete(captureId); throw error; }
    return { page: { url: page.url.slice(0, 8192), title: page.title.slice(0, 500) }, startedAt };
  }
  /** Stops a capture once (by the workspace, or by itself at a limit) and writes `frames.json` and a thumbnail beside
   * `frames.bin`; the stopped capture waits for the workspace to collect it. */
  private captureStop(captureId: string, ended?: string): Promise<CaptureResult> {
    const capture = this.captures.get(captureId);
    if (!capture) return Promise.reject(new Error('This capture is not recording on this machine'));
    capture.stopping ??= (async () => {
      await capture.tab.channel.send('Page.stopScreencast', {}, capture.tab.sessionId).catch(() => {});
      setTimeout(() => { void capture.files.remove(capture.directory).catch(() => {}); }, CAPTURE_KEEP_MS).unref();
      const frames = await capture.recorder.stop().finally(async () => { capture.unsubscribe(); await capture.file.close(); });
      const bin = join(capture.directory, 'frames.bin'), index = join(capture.directory, 'frames.json'), thumbnail = join(capture.directory, 'thumbnail.jpg');
      await capture.files.write(index, JSON.stringify(frames.index), { mode: 0o600 });
      if (frames.thumbnail) await capture.files.write(thumbnail, frames.thumbnail, { mode: 0o600 });
      return { endedAt: new Date().toISOString(), count: frames.count, width: frames.width, height: frames.height, reason: ended ?? null, files: { 'frames.bin': bin, 'frames.json': index, ...(frames.thumbnail ? { 'thumbnail.jpg': thumbnail } : {}) } };
    })();
    return capture.stopping;
  }
  private async perform(dispatch: RuntimeToolDispatch, local: LocalAttachment, args: z.infer<typeof RuntimeBrowserArgumentsSchema>, signed: RuntimeBrowserSignedGrant, signal: AbortSignal): Promise<ExecutorContent> {
    const grant = signed.body;
    if (Date.parse(grant.expiresAt) <= Date.now()) throw new Error('Browser grant expired');
    try { await stat(join(this.options.directory, 'revoked', createHash('sha256').update(signed.signature).digest('hex'))); throw new Error('Browser group stale: revoked'); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
    if (args.source !== grant.source) throw new Error('Browser source differs from grant');
    const existing = this.groups.get(grant.groupId);
    if (existing && (existing.grant.projectId !== grant.projectId || existing.grant.workspaceId !== grant.workspaceId || existing.grant.source !== grant.source)) throw new Error('Browser group owner changed');
    if (existing && existing.signature !== signed.signature) {
      await durableWrite(join(this.options.directory, 'revoked', createHash('sha256').update(existing.signature).digest('hex')), { expiresAt: existing.grant.expiresAt });
      for (const target of [...this.tabs.values()].filter(target => target.grant.groupId === grant.groupId)) {
        if (existing.scope !== this.scope(dispatch)) { await this.closeTab(target); continue; }
        target.grant = grant;
        target.refs.clear();
        clearTimeout(target.timer);
        target.timer = setTimeout(() => { void this.serial(this.profileKey(dispatch), () => this.expireGroup(grant.groupId, signed.signature)).catch(() => {}); }, Math.max(1, Date.parse(grant.expiresAt) - Date.now()));
        target.timer.unref();
        try {
          const frame = FrameTree.parse(await target.channel.send('Page.getFrameTree', {}, target.sessionId)).frameTree.frame;
          if (!this.allows(grant, frame.url)) { target.stale = true; target.reason = 'Origin excluded by renewed group grant'; }
        } catch {
          target.stale = true; target.reason = 'Renewed group cannot authorize existing target';
        }
      }
    }
    this.groups.set(grant.groupId, { grant, signature: signed.signature, scope: this.scope(dispatch) });
    if (args.action === 'tabs') {
      const tabs = grant.source === 'relay' ? await this.options.relay!.tabs(grant.groupId, signal) : await Promise.all([...this.tabs.values()].filter(tab => tab.grant.groupId === grant.groupId && !tab.stale).map(async tab => TargetInfo.parse(await tab.channel.send('Target.getTargetInfo', { targetId: tab.targetId })).targetInfo));
      return [{ type: 'text', text: JSON.stringify(tabs) }];
    }
    if (args.action === 'run') throw new Error('Browser scripts run in the cloud browser session');
    if ([...this.records.values()].some(record => record.groupId === grant.groupId && record.state === 'fenced')) throw new Error('Browser group has unresolved effect');
    let tab = args.targetId ? this.tabs.get(args.targetId) : undefined;
    if (tab && (tab.grant.groupId !== grant.groupId || tab.scope !== this.scope(dispatch))) throw new Error('Browser target outside group');
    if (tab?.stale) throw new Error('Browser target stale');
    if (args.action === 'open' && tab && grant.source === 'relay') {
      await this.options.relay!.open(signed, args, signal);
      return [{ type: 'text', text: JSON.stringify({ groupId: grant.groupId, targetId: tab.targetId, source: grant.source, expiresAt: grant.expiresAt }) }];
    }
    if (args.action === 'open' || (!tab && grant.source === 'relay')) {
      if (this.tabs.size >= 200) throw new Error('Browser tab capacity reached');
      if (args.action === 'open' && args.url) { navigation(args.url); if (!this.allows(grant, args.url)) throw new Error('Browser origin not authorized'); }
      let channel: RuntimeBrowserRelayChannel, targetId: string, profileKey: string | undefined;
      if (grant.source === 'relay') {
        if (!this.options.relay) throw new Error('User browser relay unavailable');
        const opened = await this.options.relay.open(signed, args, signal); channel = opened; targetId = opened.targetId;
      } else {
        if (args.action !== 'open') throw new Error('Browser target unavailable');
        const profile = await this.profile(dispatch, local.rootPath, signal); channel = profile.connection; profileKey = this.profileKey(dispatch);
        if (args.targetId) {
          if (!tab) throw new Error('Headless target outside group');
          targetId = tab.targetId;
          await channel.send('Target.activateTarget', { targetId });
          if (args.url) { const navigation = tab.servicePolicy?.beginNavigation(args.url); try { await channel.send('Page.navigate', { url: args.url }, tab.sessionId); } finally { navigation?.end(); } }
          return [{ type: 'text', text: JSON.stringify({ groupId: grant.groupId, targetId, source: grant.source }) }];
        }
        // Each tab gets its own window, where it is the front tab: headless Chrome does not draw a tab behind another,
        // so a capture of it would get no screencast frames (as on the cloud browser).
        targetId = z.object({ targetId: z.string() }).parse(await channel.send('Target.createTarget', { url: 'about:blank', background: true, newWindow: true })).targetId;
        profile.tabs++;
      }
      let attached: { sessionId: string };
      try { attached = z.object({ sessionId: z.string() }).parse(await channel.send('Target.attachToTarget', { targetId, flatten: true })); }
      catch (error) {
        try {
          if (grant.source === 'relay') await channel.close();
          else { await channel.send('Target.closeTarget', { targetId }); const profile = profileKey && this.profiles.get(profileKey); if (profile) profile.tabs--; }
        } catch (cleanup) { throw new BrowserEffectUncertain('Browser attach cleanup unconfirmed', { cause: cleanup }); }
        throw error;
      }
      const opened: Tab = { grant, scope: this.scope(dispatch), channel, targetId, sessionId: attached.sessionId, refs: new Map(), document: 0, stale: false, profileKey, unsubscribe: () => {}, timer: setTimeout(() => { void this.serial(this.profileKey(dispatch), () => this.expireGroup(grant.groupId, signed.signature)).catch(() => {}); }, Math.max(1, Date.parse(grant.expiresAt) - Date.now())) };
      opened.timer.unref();
      opened.unsubscribe = channel.subscribe(raw => {
        const parsed = CdpEvent.safeParse(raw); if (!parsed.success) return;
        const event = parsed.data;
        if (event.method === 'disconnected' || (event.method === 'Target.detachedFromTarget' && event.params?.sessionId === opened.sessionId) || (event.method === 'Target.targetDestroyed' && event.params?.targetId === opened.targetId)) { opened.stale = true; opened.reason = 'Browser target disconnected'; }
        if (event.sessionId !== opened.sessionId) return;
        if (event.method === 'DOM.documentUpdated' || (event.method === 'Page.frameNavigated' && !event.params?.frame?.parentId)) { opened.document++; opened.refs.clear(); }
        if (event.method === 'Page.frameNavigated' && event.params?.frame && !event.params.frame.parentId && !this.allows(opened.grant, event.params.frame.url)) { opened.stale = true; opened.reason = 'Navigation outside group origins'; }
      });
      this.tabs.set(targetId, opened); tab = opened;
      try { await channel.send('Page.enable', {}, opened.sessionId); await channel.send('DOM.enable', {}, opened.sessionId); }
      catch (error) { try { await this.closeTab(opened, true); } catch (cleanup) { throw new BrowserEffectUncertain('Browser open cleanup unconfirmed', { cause: cleanup }); } throw error; }
      if (grant.source === 'headless' && this.options.services) {
        const services = this.options.services;
        opened.servicePolicy = new BrowserServicePolicy(hostname => services.workspaceServiceHostname(hostname, grant));
        opened.closeServices = await attachBrowserServiceForward(channel, opened.sessionId, services, () => { opened.stale = true; opened.reason = 'Hosted service authorization failed'; }, opened.servicePolicy);
      }
      if (args.action === 'open' && args.url && grant.source === 'headless') { const navigation = opened.servicePolicy?.beginNavigation(args.url); try { await channel.send('Page.navigate', { url: args.url }, opened.sessionId); } finally { navigation?.end(); } }
      if (args.action === 'open') return [{ type: 'text', text: JSON.stringify({ groupId: grant.groupId, targetId, source: grant.source, expiresAt: grant.expiresAt }) }];
    } else if (grant.source === 'relay' && tab) {
      await this.options.relay!.open(signed, args, signal);
    }
    if (!tab || tab.stale || Date.parse(tab.grant.expiresAt) <= Date.now()) throw new Error('Browser target stale or outside scope');
    const frame = FrameTree.parse(await tab.channel.send('Page.getFrameTree', {}, tab.sessionId)).frameTree.frame;
    if (!this.allows(grant, frame.url)) { tab.stale = true; throw new Error('Browser origin outside group'); }
    const active = tab;
    const send = async (method: string, params: Record<string, unknown> = {}) => {
      signal.throwIfAborted(); if (active.stale) throw new Error('Browser tab stale');
      const navigation = method === 'Page.navigate' && typeof params.url === 'string' ? active.servicePolicy?.beginNavigation(params.url) : undefined;
      try { return await active.channel.send(method, params, active.sessionId); }
      finally { navigation?.end(); }
    };
    const effect = ['act', 'navigate', 'evaluate'].includes(args.action);
    const fenceId = `fence-${grant.groupId}`, fencePath = join(this.options.directory, 'fences', fenceId);
    if (effect) {
      const entry: Recovery = { id: fenceId, groupId: grant.groupId, projectId: dispatch.projectId, workspaceId: dispatch.workspaceId, state: 'fenced', reason: 'Browser operation outcome uncertain', path: fencePath, targetId: tab.targetId, expiresAt: grant.expiresAt, source: grant.source };
      await durableWrite(fencePath, entry); this.records.set(fenceId, entry);
    }
    let uncertain = false;
    try {
      return await performBrowserAction({
        tab, args, frame, signal, send,
        close: () => this.closeTab(tab, true),
        allows: url => this.allows(grant, url),
        artifact: text => this.outputs.put(JSON.stringify([dispatch.projectId, dispatch.workspaceId]), text, dispatch.machineId),
        selectAllModifier: process.platform === 'darwin' ? 4 : 2,
      });
    } catch (error) {
      uncertain = effect && (error instanceof BrowserEffectUncertain || signal.aborted);
      if (uncertain) { tab.stale = true; tab.reason = 'Browser effect uncertain'; tab.refs.clear(); }
      throw error;
    } finally { if (effect && !uncertain) { await rm(fencePath, { force: true }); this.records.delete(fenceId); } }
  }
}
