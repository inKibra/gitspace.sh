// After the machine's sandbox came to keep more in (its setting, an administrator's permission, or a release that closes a
// hole: `TIGHTENED`), GitSpace ends what it started for workspaces before: those programs do what a workspace's files or
// messages tell them, with less around them. Commands and terminals get a moment first; declared services and projects'
// Docker start again. Until all of it is gone the machine reports what still runs so (`commandSandboxReport`).
//
// What runs by the rules of an earlier release that keep in as much goes on. It is named beside the machine's sandbox, and
// renewed when someone asks for that.
import { brokersWith, commandSandbox, endBroker, endPrograms, hasOtherRules, isBehind, mcpServersBehind, noteEnded, programsLeft, type BoundaryStrength, type EarlierBroker, type ProgramLeft } from '@gitspace/supervisor';
import type { WorkspaceOlder } from '@gitspace/protocol/deployment';
import { ATTACHMENT_SERVICE } from './cache-services.js';
import { coalesced } from './coalesced.js';
import { allInside, everythingInside, showOlder, showOutside } from './command-sandbox.js';
import type { ContainerEngines } from './container-engines.js';
import type { WorkspaceHubTerminalCoordinator } from './workspace-hub.js';

const STARTED_BEFORE = 'This was started before this machine’s sandbox, as it is now, applied to it.';
/** What a terminal says that is about to be ended. */
export const ENDS_SOON = `${STARTED_BEFORE} GitSpace ends it once the commands running here are done, within a minute: save your work. A new terminal runs inside.`;
/** What whoever used or waited for a program reads once it is ended. */
export const ENDED = `${STARTED_BEFORE} GitSpace ended it. Start it again, and it runs inside.`;

export interface BoundaryRenewalOptions {
  readonly environmentRoot: string;
  /** Every checkout this machine holds. */
  readonly checkouts: () => readonly { projectId: string; workspaceId: string; rootPath: string }[];
  readonly terminals: Pick<WorkspaceHubTerminalCoordinator, 'announceEnding' | 'keepLast'>;
  /** `start`: a service a person's terminals hold. `startAttached`: one of the workspace's attachment here, as its Services
   * list and its agent start them. */
  readonly services: Readonly<Record<'start' | 'startAttached', (workspaceId: string, name: string) => Promise<unknown>>>;
  readonly engines: Pick<ContainerEngines, 'startedWith' | 'renew'>;
  /** Ends the managed browsers started in less of a boundary. */
  readonly endBrowsers: (wanted: BoundaryStrength) => Promise<void>;
  /** The machine's report changed: the account is to hear it. */
  readonly changed: () => void;
  /** How long commands and terminals may finish. */
  readonly momentMs?: number;
}

/** What of one workspace is to end. `busy`: the commands and terminals among it, which get the moment. */
interface Earlier { readonly projectId: string; readonly workspaceId: string; readonly brokers: readonly EarlierBroker[]; readonly left: readonly ProgramLeft[]; readonly terminals: readonly string[]; readonly busy: boolean }

/** After this many tries what won't end is tried again only once a minute. */
const TRIES = 3;

const failed = (step: string, id: string) => (error: unknown) => console.error(JSON.stringify({ event: 'sandbox_renewal_failed', step, id, message: error instanceof Error ? error.message : String(error) }));

export class BoundaryRenewal {
  /** Declared services that were ended and start again, as they were started, once nothing of their workspace, nor its
   * project's Docker, is left to end. */
  private readonly restart = new Map<string, Map<string, 'start' | 'startAttached'>>();
  private until = 0;
  private asked = false;
  private wake: (() => void) | undefined;
  private stopped = false;
  constructor(private readonly options: BoundaryRenewalOptions) {}

  /** Ends what runs with less around it, if anything can; at once where nobody works in it. */
  readonly run = coalesced(() => this.pass());

  /** Gives nothing more time. Where nothing runs with less around it, renews what goes on by older rules. */
  endNow(): void {
    this.until = 0;
    this.wake?.();
    if (!everythingInside()) return;
    this.asked = true;
    void this.run();
  }
  stop(): void { this.stopped = true; this.wake?.(); }

  /** Names what goes on by the rules of an earlier release. */
  async name(): Promise<void> {
    const wanted = commandSandbox()?.strength ?? null, older = (held: BoundaryStrength | null) => wanted !== null && hasOtherRules(held, wanted);
    const inside = wanted !== null && everythingInside();
    const [brokers, engines] = inside ? await Promise.all([brokersWith(older), this.options.engines.startedWith(older)]) : [[], []];
    const running = this.byWorkspace(brokers, []).map((entry): WorkspaceOlder => {
      const live = entry.brokers.flatMap(broker => broker.live), service = `gitspace:${entry.workspaceId}:service:`;
      const services = live.filter(({ name, owner }) => ATTACHMENT_SERVICE.test(name) || owner?.startsWith(service)).length;
      return { workspaceId: entry.workspaceId, services, terminals: entry.terminals.length, others: live.length - services - entry.terminals.length };
    });
    if (await showOlder(running.filter(({ services, terminals, others }) => services + terminals + others > 0), engines.filter(engine => engine.running).map(engine => engine.projectId))) this.options.changed();
  }

  private async pass(): Promise<void> {
    const sandbox = commandSandbox(), wanted = sandbox?.strength ?? null, asked = this.asked;
    this.asked = false;
    if (wanted === null || (everythingInside() && !asked)) {
      await this.startServices([], []);
      return this.name();
    }
    const which = (held: BoundaryStrength | null) => asked ? hasOtherRules(held, wanted) : isBehind(held, wanted);
    this.until = asked ? 0 : Date.now() + (this.options.momentMs ?? 60_000);
    for (let tries = 0; !this.stopped && commandSandbox() === sandbox;) {
      const [found, engines] = await Promise.all([this.look(which), this.options.engines.startedWith(which)]), servers = mcpServersBehind(wanted);
      const docker = engines.map(({ projectId }) => projectId);
      await this.startServices(found, docker);
      if (!found.length && !servers.length && !docker.length) {
        await this.options.endBrowsers(wanted).catch(failed('browsers', ''));
        if (commandSandbox() !== sandbox) return;
        await allInside(wanted);
        this.options.changed();
        return this.name();
      }
      if (!asked && await showOutside(found.map(({ workspaceId, brokers, left }) => ({ workspaceId, programs: brokers.reduce((sum, broker) => sum + broker.live.length, left.length) })), docker)) this.options.changed();
      // Somebody at work in one workspace of a project uses its Docker, and the services of the others.
      const due = Date.now() >= this.until, busy = new Set(found.flatMap(entry => entry.busy ? [entry.projectId] : []));
      const waits = (entry: Earlier) => !due && (entry.busy || (docker.includes(entry.projectId) && busy.has(entry.projectId)));
      const ending = found.filter(entry => !waits(entry)), renewing = docker.filter(projectId => due || !busy.has(projectId));
      for (const entry of found) if (waits(entry)) this.options.terminals.announceEnding(entry.workspaceId, entry.terminals, ENDS_SOON);
      await Promise.all([
        ...ending.map(entry => this.end(entry).catch(failed('end', entry.workspaceId))), ...renewing.map(projectId => this.options.engines.renew(projectId).catch(failed('docker', projectId))),
        ...due ? servers.map(server => server.close().catch(failed('mcp', ''))) : [],
      ]);
      if (due) tries += 1;
      await this.pause(tries > TRIES ? 60_000 : ending.length || renewing.length ? 100 : 1_000);
    }
  }

  private pause(milliseconds: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, milliseconds);
    this.wake = () => { clearTimeout(timer); resolve(); };
    return promise;
  }

  private async look(which: (held: BoundaryStrength | null) => boolean): Promise<Earlier[]> {
    const [brokers, left] = await Promise.all([brokersWith(which), programsLeft(this.options.checkouts(), this.options.environmentRoot)]);
    return this.byWorkspace(brokers, left);
  }

  private byWorkspace(brokers: readonly EarlierBroker[], left: readonly ProgramLeft[]): Earlier[] {
    const workspaces = this.options.checkouts();
    return [...new Map(workspaces.map(({ workspaceId, projectId }) => [workspaceId, projectId]))].flatMap(([workspaceId, projectId]): Earlier[] => {
      const roots = workspaces.filter(entry => entry.workspaceId === workspaceId).map(({ rootPath }) => rootPath);
      const own = brokers.filter(({ project }) => roots.some(root => project === root || project.startsWith(`${root}/`)));
      const theirs = left.filter(program => program.workspaceId === workspaceId);
      if (!own.length && !theirs.length) return [];
      const live = own.flatMap(broker => broker.live);
      const terminals = live.filter(daemon => daemon.owner === `gitspace:${workspaceId}:user`).map(({ name }) => name);
      return [{ projectId, workspaceId, brokers: own, left: theirs, terminals, busy: terminals.length > 0 || live.some(({ name }) => /^(?:exec|life)-/u.test(name)) }];
    });
  }

  private async end({ workspaceId, brokers, terminals }: Earlier): Promise<void> {
    const service = `gitspace:${workspaceId}:service:`, services = this.restart.get(workspaceId) ?? new Map<string, 'start' | 'startAttached'>();
    this.restart.set(workspaceId, services);
    await Promise.all(brokers.map(async broker => {
      const { client } = broker;
      await Promise.all(broker.live.map(async ({ id, name, owner }) => {
        noteEnded(id, ENDED);
        const attached = ATTACHMENT_SERVICE.exec(name)?.[1];
        if (owner?.startsWith(service)) services.set(owner.slice(service.length), 'start');
        else if (attached !== undefined && owner?.startsWith('workspace:')) services.set(attached, 'startAttached');
        if (terminals.includes(name)) {
          await this.options.terminals.keepLast(workspaceId, client, name, ENDED).catch(failed('terminal', workspaceId));
          // A shell keeps its history on this one, and an editor what was not saved, if they get to it.
          await client.request({ op: 'send', name, signal: 'SIGHUP' }).then(() => client.request({ op: 'wait', name, for: 'exit', timeoutMs: 3_000 })).catch(() => null);
        }
        await client.request({ op: 'stop', name, timeoutMs: 5_000 }).catch(failed('stop', workspaceId));
      }));
      // Whoever ran a command asks for its output once it ended.
      await endBroker(broker, broker.live.some(({ name }) => name.startsWith('exec-')) ? 12_000 : 0);
    }));
    await endPrograms((await programsLeft(this.options.checkouts(), this.options.environmentRoot)).filter(program => program.workspaceId === workspaceId));
  }

  /** Starts what was ended of workspaces with nothing left to end. `docker`: the projects whose Docker is still to come. */
  private async startServices(earlier: readonly Pick<Earlier, 'workspaceId'>[], docker: readonly string[]): Promise<void> {
    const waiting = new Set([...earlier.map(({ workspaceId }) => workspaceId), ...this.options.checkouts().flatMap(({ projectId, workspaceId }) => docker.includes(projectId) ? [workspaceId] : [])]);
    for (const [workspaceId, services] of this.restart) {
      if (waiting.has(workspaceId)) continue;
      this.restart.delete(workspaceId);
      for (const [name, how] of services) await this.options.services[how](workspaceId, name).catch(failed(`service ${name}`, workspaceId));
    }
  }
}
