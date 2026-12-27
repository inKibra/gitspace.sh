// After the machine's sandbox came to keep more in (an update, its setting, or an administrator's permission), GitSpace
// ends what it started for workspaces before: those programs are outside, and do what a workspace's files or messages tell
// them. Commands and terminals get a moment first; declared services start again, inside. Until all of it is gone the
// machine reports what still runs outside instead of its sandbox (`commandSandboxReport`).
import { brokersBehind, brokersWithLogins, commandSandbox, endBroker, endPrograms, mcpServersBehind, noteEnded, programsLeft, type BoundaryStrength, type BrokerBehind, type ProgramLeft } from '@gitspace/supervisor';
import { ATTACHMENT_SERVICE } from './cache-services.js';
import { coalesced } from './coalesced.js';
import { allInside, everythingInside, showOutside } from './command-sandbox.js';
import type { WorkspaceHubTerminalCoordinator } from './workspace-hub.js';

const STARTED_BEFORE = 'This was started before this machine’s sandbox applied to it, so it ran outside.';
/** What a terminal says that is about to be ended. */
export const ENDS_SOON = 'This was started before this machine’s sandbox applied to it, so it runs outside. GitSpace ends it once the commands running here are done, within a minute: save your work. A new terminal runs inside.';
/** What whoever used or waited for a program reads once it is ended. */
export const ENDED = `${STARTED_BEFORE} GitSpace ended it. Start it again, and it runs inside.`;
/** The same for a program that had a login its project may no longer use. */
export const LOGIN_ENDED = 'This ran with a login of this computer that the project may no longer use, so GitSpace ended it. Start it again, and it runs without that login.';
/** The same while the machine only holds the login back (`loginsHere`). */
export const LOGIN_WITHHELD = 'This ran with a login of this computer, which projects may use only while its command sandbox is Full. It isn’t Full now, so GitSpace ended it. Start it again, and it runs without that login.';

export interface BoundaryRenewalOptions {
  readonly environmentRoot: string;
  /** Every checkout this machine holds. */
  readonly checkouts: () => readonly { workspaceId: string; rootPath: string }[];
  readonly terminals: Pick<WorkspaceHubTerminalCoordinator, 'announceEnding' | 'keepLast'>;
  /** `start`: a service a person's terminals hold. `startAttached`: one of the workspace's attachment here, as its Services
   * list and its agent start them. */
  readonly services: Readonly<Record<'start' | 'startAttached', (workspaceId: string, name: string) => Promise<unknown>>>;
  /** Ends the managed browsers started in less of a boundary. */
  readonly endBrowsers: (wanted: BoundaryStrength) => Promise<void>;
  /** The machine's report changed: the account is to hear it. */
  readonly changed: () => void;
  /** How long commands and terminals may finish. */
  readonly momentMs?: number;
}

/** What runs outside of one workspace. `busy`: the commands and terminals among it, which get the moment. */
interface Outside { readonly workspaceId: string; readonly brokers: readonly BrokerBehind[]; readonly left: readonly ProgramLeft[]; readonly terminals: readonly string[]; readonly busy: boolean }

/** After this many tries what won't end is tried again only once a minute. */
const TRIES = 3;

const failed = (step: string, workspaceId: string) => (error: unknown) => console.error(JSON.stringify({ event: 'sandbox_renewal_failed', step, workspaceId, message: error instanceof Error ? error.message : String(error) }));

export class BoundaryRenewal {
  /** Declared services that were ended and start again, as they were started, once nothing of their workspace runs
   * outside. */
  private readonly restart = new Map<string, Map<string, 'start' | 'startAttached'>>();
  private until = 0;
  private wake: (() => void) | undefined;
  private stopped = false;
  constructor(private readonly options: BoundaryRenewalOptions) {}

  /** Ends what runs outside, if anything can; at once where nobody works in it. */
  readonly run = coalesced(() => this.pass());

  /** Gives nothing more time. */
  endNow(): void { this.until = 0; this.wake?.(); }
  stop(): void { this.stopped = true; this.wake?.(); }

  /** Ends at once what runs with a login of the computer's user that its project may not use now. */
  async endLogins(): Promise<void> {
    const sandbox = commandSandbox();
    if (!sandbox) return;
    const found = this.byWorkspace(await brokersWithLogins(project => sandbox.options.workspaceOf(project)?.logins ?? []), []);
    await Promise.all(found.map(entry => {
      const withheld = entry.brokers.some(({ project }) => sandbox.options.workspaceOf(project)?.withheldLogins !== undefined);
      return this.end(entry, withheld ? LOGIN_WITHHELD : LOGIN_ENDED).catch(failed('login', entry.workspaceId));
    }));
    await this.startServices([...this.restart.keys()].filter(id => !found.some(({ workspaceId }) => workspaceId === id)).map(workspaceId => ({ workspaceId })));
  }

  private async pass(): Promise<void> {
    const sandbox = commandSandbox(), wanted = sandbox?.strength ?? null;
    if (wanted === null || everythingInside()) return this.startServices([]);
    this.until = Date.now() + (this.options.momentMs ?? 60_000);
    for (let tries = 0; !this.stopped && commandSandbox() === sandbox;) {
      const found = await this.look(wanted), servers = mcpServersBehind(wanted);
      await this.startServices(found);
      if (!found.length && !servers.length) {
        await this.options.endBrowsers(wanted).catch(failed('browsers', ''));
        if (commandSandbox() !== sandbox) return;
        await allInside(wanted);
        this.options.changed();
        return;
      }
      if (await showOutside(found.map(({ workspaceId, brokers, left }) => ({ workspaceId, programs: brokers.reduce((sum, broker) => sum + broker.live.length, left.length) })))) this.options.changed();
      const due = Date.now() >= this.until, ending = found.filter(entry => due || !entry.busy);
      for (const entry of found) if (!ending.includes(entry)) this.options.terminals.announceEnding(entry.workspaceId, entry.terminals, ENDS_SOON);
      await Promise.all([...ending.map(entry => this.end(entry).catch(failed('end', entry.workspaceId))), ...due ? servers.map(server => server.close().catch(failed('mcp', ''))) : []]);
      if (due) tries += 1;
      await this.pause(tries > TRIES ? 60_000 : ending.length ? 100 : 1_000);
    }
  }

  private pause(milliseconds: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, milliseconds);
    this.wake = () => { clearTimeout(timer); resolve(); };
    return promise;
  }

  private async look(wanted: BoundaryStrength): Promise<Outside[]> {
    const [brokers, left] = await Promise.all([brokersBehind(wanted), programsLeft(this.options.checkouts(), this.options.environmentRoot)]);
    return this.byWorkspace(brokers, left);
  }

  private byWorkspace(brokers: readonly BrokerBehind[], left: readonly ProgramLeft[]): Outside[] {
    const workspaces = this.options.checkouts();
    return [...new Set(workspaces.map(({ workspaceId }) => workspaceId))].flatMap((workspaceId): Outside[] => {
      const roots = workspaces.filter(entry => entry.workspaceId === workspaceId).map(({ rootPath }) => rootPath);
      const own = brokers.filter(({ project }) => roots.some(root => project === root || project.startsWith(`${root}/`)));
      const theirs = left.filter(program => program.workspaceId === workspaceId);
      if (!own.length && !theirs.length) return [];
      const live = own.flatMap(broker => broker.live);
      const terminals = live.filter(daemon => daemon.owner === `gitspace:${workspaceId}:user`).map(({ name }) => name);
      return [{ workspaceId, brokers: own, left: theirs, terminals, busy: terminals.length > 0 || live.some(({ name }) => /^(?:exec|life)-/u.test(name)) }];
    });
  }

  private async end({ workspaceId, brokers, terminals }: Outside, why = ENDED): Promise<void> {
    const service = `gitspace:${workspaceId}:service:`, services = this.restart.get(workspaceId) ?? new Map<string, 'start' | 'startAttached'>();
    this.restart.set(workspaceId, services);
    await Promise.all(brokers.map(async broker => {
      const { client } = broker;
      await Promise.all(broker.live.map(async ({ id, name, owner }) => {
        noteEnded(id, why);
        const attached = ATTACHMENT_SERVICE.exec(name)?.[1];
        if (owner?.startsWith(service)) services.set(owner.slice(service.length), 'start');
        else if (attached !== undefined && owner?.startsWith('workspace:')) services.set(attached, 'startAttached');
        if (terminals.includes(name)) {
          await this.options.terminals.keepLast(workspaceId, client, name, why).catch(failed('terminal', workspaceId));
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

  private async startServices(outside: readonly Pick<Outside, 'workspaceId'>[]): Promise<void> {
    for (const [workspaceId, services] of this.restart) {
      if (outside.some(entry => entry.workspaceId === workspaceId)) continue;
      this.restart.delete(workspaceId);
      for (const [name, how] of services) await this.options.services[how](workspaceId, name).catch(failed(`service ${name}`, workspaceId));
    }
  }
}
