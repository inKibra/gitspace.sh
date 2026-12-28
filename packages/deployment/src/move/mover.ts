import { createHash, randomUUID } from 'node:crypto';
import { addressChange, type AddressChange, type MovedObject, type MovedRepository, type MovedWorkspace, type MoveFacts, type MoveKind, type ObjectOutline, type WorkspaceSave } from '@gitspace/protocol/account-move';
import { MoveError, type Install, type MovingObject } from './install.js';

/**
 * Moves one account from the install it works at to an empty one that is asleep, and says what it does in plain words.
 * `rehearse` leaves the source alone; `move` stops it. Where each object stands is kept in the object itself, so either
 * can be run again after it broke off: it goes on with what is missing.
 */

/** Brings Git repositories whole: every ref, and all history the source holds. */
export interface RepositoryCarrier {
  /** Copies what the target lacks of `repository`. Throws, naming why, when it cannot come whole. */
  carry(repository: MovedRepository, from: Install, to: Install): Promise<'carried' | 'same'>;
  /** What the target lacks or has otherwise, in words; null when it holds the same refs and all they reach. */
  difference(repository: MovedRepository, from: Install, to: Install): Promise<string | null>;
}

export interface MoverOptions {
  from: Install;
  to: Install;
  git: RepositoryCarrier;
  say: (line: string) => void;
}
export interface StopOptions {
  /** Stop the turns and programs that run, instead of refusing. */
  stopRunning: boolean;
  /** Go on although files are only on a computer that could not save them. */
  leaveUnsaved: boolean;
}

/** Requests under way at once. */
const AT_ONCE = 6;
async function eachOf<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await run(item);
  }));
}

/** Whether Cell takes a Durable Object by this name (`compactObjectName` in the account Worker). */
function hasCellKey(name: string): boolean {
  return /^(?!b\.|u\.)[A-Za-z0-9_.-]{1,160}$/u.test(name) || new TextEncoder().encode(name).byteLength <= 118;
}

/** Files named by what is in them, or by an id made for them: one that is there is the same one. */
const NEVER_CHANGED = /(?:sha256\/|objects\/|^artifacts\/)[a-f0-9]{64}$|\/upload\/[0-9a-f-]{36}$|^mail\//u;
const counted = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;
const megabytes = (bytes: number) => `${(bytes / 1_000_000).toLocaleString('en-US', { maximumFractionDigits: 1 })} MB`;
const labelOf = ({ binding, name }: MovedObject) => `${binding} ${name}`;
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);

interface Sides { from: MoveFacts; to: MoveFacts; change: AddressChange }
interface Unsaved { workspace: string; save: WorkspaceSave }

export class Mover {
  constructor(private readonly options: MoverOptions) {}

  // --- What a person asks for ---

  /** What there is and how much, and what stands in the way. Writes nothing. */
  async plan(): Promise<void> {
    const { from, to, say } = this.options;
    const sides = await this.sides();
    const objects = await from.objects(sides.to);
    let rows = 0;
    await eachOf(objects, async object => { for (const table of (await from.object(object.binding, object.name).outline(null)).tables) rows += table.rows; });
    say(`${sides.from.accountUrl} → ${sides.to.accountUrl}`);
    say(`${counted(objects.length, 'object')} with ${counted(rows, 'row')}. ${counted(objects.filter(({ name, as }) => name !== as).length, 'object')} get another name at the new address.`);
    const files = await this.allFiles(from);
    say(`${counted(files.files.size, 'file')}, ${megabytes([...files.files.values()].reduce((sum, size) => sum + size, 0))}. ${counted(files.left, 'release file')} stay behind: the new install has its own release.`);
    say(`${counted((await from.repositories()).length, 'Git repository', 'Git repositories')}.`);
    const arrived = await this.arrived(objects);
    say(arrived === 0 ? 'Nothing has arrived at the new address yet.' : `${counted(arrived, 'object')} stand at the new address already.`);
    if (!sides.to.asleep) say(`${to.url} is awake. An account arrives only while it is asleep (ACCOUNT_ASLEEP).`);
    const running = await this.running();
    for (const line of running.lines) say(`Runs now: ${line}`);
    say(running.lines.length === 0 ? 'Nothing runs now.' : 'The move waits until none of this runs.');
    if (running.offline.length > 0) say(`Offline, so not asked: ${running.offline.join(', ')}.`);
  }

  /** Copies the account to look at it there. The source works on and is not changed. */
  async rehearse(options: { again: boolean }): Promise<void> {
    const sides = await this.sides();
    this.assertAsleep(sides);
    const objects = await this.options.from.objects(sides.to);
    await this.copyObjects(vaultFirst(objects), sides, 'rehearsal', options.again);
    await this.copyFiles();
    await this.copyRepositories();
    this.options.say(`The rehearsal stands at ${sides.to.accountUrl}. It is asleep and stays so: this copy can never be woken. ${sides.from.accountUrl} was not changed.`);
  }

  /** Moves the account. Everything large goes ahead while it still works; then it stops, and what is left follows. */
  async move(options: StopOptions): Promise<void> {
    const { from, say } = this.options, sides = await this.sides();
    if (!sides.to.asleep) return this.wake(sides);
    let objects = await from.objects(sides.to);
    if ((await from.object('CREDENTIALS', sides.from.accountId).status()).state !== 'moved') {
      await this.quiet(options);
      say('The account still works while its files and repositories go ahead.');
      // Files are stored with keys of the vault, so a copy of the vault goes first.
      await this.copyObjects(objects.filter(({ binding }) => binding === 'CREDENTIALS'), sides, 'rehearsal', true);
      await this.copyFiles();
      await this.copyRepositories();
      await this.quiet(options);
      objects = await from.objects(sides.to);
      say(`Standstill: ${sides.from.accountUrl} stops now.`);
    } else say(`${sides.from.accountUrl} has stopped already. The move goes on.`);
    const goingBack = 'Run `move` again to go on, or `return` to have the account work where it was.';
    try {
      // Until a pass finds nothing new: an object made while the others stopped stops too.
      const stopped = new Set<string>();
      for (let fresh = objects; fresh.length > 0; fresh = objects.filter(object => !stopped.has(labelOf(object)))) {
        await eachOf(fresh, async object => { await from.object(object.binding, object.name).outline(sides.to.accountUrl); stopped.add(labelOf(object)); });
        objects = await from.objects(sides.to);
      }
      say(`${counted(stopped.size, 'object')} stopped.`);
      await this.copyObjects(vaultFirst(objects), sides, 'move', false);
      await this.copyFiles();
      await this.copyRepositories();
      if (!await this.check()) throw new Error('The two addresses do not hold the same.');
    } catch (error) {
      throw new Error(`${reasonOf(error)}\n${goingBack}`, { cause: error });
    }
    say(`Everything stands at ${sides.to.accountUrl}, still asleep. Deploy it without ACCOUNT_ASLEEP, then run \`move\` once more: that sets the alarms, and the account works there.`);
  }

  /** Whether both addresses hold the same: every row and entry, file, ref and commit. */
  async check(): Promise<boolean> {
    const { from, to, git, say } = this.options, sides = await this.sides();
    const differences: string[] = [];
    const objects = await from.objects(sides.to);
    await eachOf(objects, async object => {
      const found = await this.objectDifference(from.object(object.binding, object.name), to.object(object.binding, object.as), sides.change);
      if (found.length > 0) differences.push(`${labelOf(object)}: ${found.join(', ')}`);
    });
    const [here, there] = await Promise.all([this.allFiles(from), this.allFiles(to)]);
    for (const [key, size] of here.files) if (there.files.get(key) !== size) differences.push(`File ${key} ${there.files.has(key) ? 'has another size' : 'is missing'}`);
    const repositories = await from.repositories();
    for (const repository of repositories) {
      const difference = await git.difference(repository, from, to);
      if (difference !== null) differences.push(`Repository ${repository.name}: ${difference}`);
    }
    for (const line of differences.sort()) say(`Differs: ${line}`);
    say(differences.length === 0
      ? `The same at both addresses: ${counted(objects.length, 'object')}, ${counted(here.files.size, 'file')}, ${counted(repositories.length, 'repository', 'repositories')} with all their history.`
      : `${counted(differences.length, 'difference')}. What either side did since the copy differs too: the account working on at ${sides.from.accountUrl}, or a workspace opened at ${sides.to.accountUrl}, which writes that it was.`);
    return differences.length === 0;
  }

  /** The way back: the account works again where it was. */
  async return(): Promise<void> {
    const { from, say } = this.options, sides = await this.sides();
    if (!sides.to.asleep) throw new Error(`${sides.to.accountUrl} is awake: the account works there now, and what it did since would be lost.`);
    // The vault first: the others ask it who may do what.
    await eachOf(vaultFirst(await from.objects(sides.to)), async object => { await from.object(object.binding, object.name).return(); });
    say(`The account works at ${sides.from.accountUrl} again, with the alarms it had. A later \`move\` copies it anew.`);
  }

  // --- Its parts ---

  private async sides(): Promise<Sides> {
    const [from, to] = await Promise.all([this.options.from.facts(), this.options.to.facts()]);
    if (from.accountId !== to.accountId) throw new Error(`${to.accountUrl} is another account: it has to be deployed with the root public key of the one that moves.`);
    if (from.accountUrl === to.accountUrl) throw new Error('Both addresses are the same install.');
    if (from.release !== to.release) throw new Error(`The two installs run different releases (${from.release ?? 'a development build'} and ${to.release ?? 'a development build'}). Deploy the same one to both.`);
    return { from, to, change: addressChange(from, to) };
  }

  private assertAsleep({ to }: Sides): void {
    if (!to.asleep) throw new Error(`${to.accountUrl} is awake. An account arrives only while it is asleep (ACCOUNT_ASLEEP).`);
  }

  private async arrived(objects: readonly MovedObject[]): Promise<number> {
    let arrived = 0;
    await eachOf(objects, async ({ binding, as }) => { if ((await this.options.to.object(binding, as).status()).state === 'arrived') arrived++; });
    return arrived;
  }

  /** What works right now, in words, and the computers that could not be asked. */
  private async running(): Promise<{ lines: string[]; offline: string[]; busy: MovedWorkspace[]; attached: { workspace: MovedWorkspace; machineId: string }[] }> {
    const { from } = this.options, { workspaces, automations } = await from.workspaces();
    const lines = automations.map(({ name }) => `automation ${name}`), offline: string[] = [], busy: MovedWorkspace[] = [], attached: { workspace: MovedWorkspace; machineId: string }[] = [];
    await eachOf(workspaces, async workspace => {
      const { turns, programs, machines, unread } = await from.work(workspace);
      if (turns > 0) lines.push(`${workspace.name}: ${counted(turns, 'agent')} working`);
      for (const { machineId, name } of programs) lines.push(`${workspace.name}: ${name} on ${machineId}`);
      for (const line of unread) lines.push(`${workspace.name}: could not be asked: ${line}`);
      if (turns > 0 || programs.length > 0) busy.push(workspace);
      for (const { machineId, online } of machines) if (online) attached.push({ workspace, machineId }); else offline.push(`${machineId} (${workspace.name})`);
    });
    return { lines: lines.sort(), offline: offline.sort(), busy, attached };
  }

  /** Nothing runs and every computer has saved, or the move does not go on. */
  private async quiet({ stopRunning, leaveUnsaved }: StopOptions): Promise<void> {
    const { from, say } = this.options;
    let running = await this.running();
    if (running.lines.length > 0 && stopRunning) {
      say(`Stopping what runs: ${running.lines.join('; ')}.`);
      await eachOf(running.busy, workspace => from.stopWork(workspace));
      running = await this.running();
    }
    if (running.lines.length > 0) throw new Error(`Something still runs, so nothing was stopped:\n${running.lines.map(line => `  ${line}`).join('\n')}\nWait for it, or run \`move --stop-running\`.`);
    const unsaved: Unsaved[] = [];
    await eachOf(running.attached, async ({ workspace, machineId }) => {
      const save = await from.save(workspace, machineId);
      if (!save.saved) unsaved.push({ workspace: workspace.name, save });
    });
    say(`${counted(running.attached.length - unsaved.length, 'checkout')} saved to the cloud.`);
    const left = [
      ...unsaved.map(({ workspace, save }) => `${workspace} on ${save.machineId}: ${[save.reason, ...save.unsaved].filter(Boolean).join(', ')}`),
      ...running.offline.map(machine => `${machine}: offline, so nobody knows whether it holds more than the cloud`),
    ];
    for (const line of left) say(`Not saved: ${line}`);
    if (left.length > 0 && !leaveUnsaved) throw new Error('Some work is only on a computer, so nothing was stopped. Save it, or run `move --leave-unsaved`: it stays on that computer, and the account does not have it.');
  }

  private async copyObjects(objects: readonly MovedObject[], sides: Sides, kind: MoveKind, again: boolean): Promise<void> {
    if (sides.to.cellObjectKeys) {
      const nameless = objects.filter(({ as }) => !hasCellKey(as));
      if (nameless.length > 0) throw new Error(`Cell has no key for these names, so they cannot arrive: ${nameless.map(labelOf).join(', ')}`);
    }
    let copied = 0, there = 0;
    const [vault, ...others] = vaultFirst(objects);
    const one = async (object: MovedObject) => { if (await this.copyObject(object, sides, kind, again)) copied++; else there++; };
    if (vault) await one(vault);
    await eachOf(others, one);
    this.options.say(`${counted(copied, 'object')} copied${there > 0 ? `, ${there} there already` : ''}.`);
  }

  /** Whether the object was copied now; false when it stands there already. One that broke off starts again. */
  private async copyObject(object: MovedObject, { to, change }: Sides, kind: MoveKind, again: boolean): Promise<boolean> {
    const source = this.options.from.object(object.binding, object.name), target = this.options.to.object(object.binding, object.as);
    for (let attempt = 1; ; attempt++) {
      const outline = await source.outline(kind === 'move' ? to.accountUrl : null);
      const status = await target.status();
      if (status.state === 'arrived' && status.kind === kind && (kind === 'move' ? status.movedAt === outline.movedAt : !again || attempt > 1)) return attempt > 1;
      try { await this.carryObject(source, target, outline, kind, change); return true; }
      catch (error) {
        if (attempt >= 3 || !(error instanceof MoveError) || error.code !== 'MOVE_FAILED') throw new Error(`${labelOf(object)} did not arrive: ${reasonOf(error)}`, { cause: error });
      }
    }
  }

  private async carryObject(source: MovingObject, target: MovingObject, outline: ObjectOutline, kind: MoveKind, change: AddressChange): Promise<void> {
    const copy = randomUUID();
    await target.begin(copy, kind, outline);
    const tables = [];
    for (const table of outline.tables) {
      let rows = 0;
      for (let after: string | null = null, more = true; more;) {
        const page = await source.rows(table.name, after);
        if (page.text === null) throw new Error(`${table.name} came without its rows`);
        if (page.count > 0) await target.loadRows(copy, table.name, after, page.text, page.digest);
        rows += page.count;
        after = page.next;
        more = after !== null;
      }
      // An object that has stopped holds what its outline says; one that works on may have written since.
      if (kind === 'move' && rows !== table.rows) throw new Error(`${rows} of ${table.rows} rows of ${table.name} were read`);
      tables.push({ ...table, rows });
    }
    let entries = 0;
    for (let after: string | null = null, more = true; more;) {
      const page = await source.entries(after);
      if (page.text === null) throw new Error('Entries came without their values');
      if (page.count > 0) await target.loadEntries(copy, page.text, page.digest);
      entries += page.count;
      after = page.next;
      more = after !== null;
    }
    await target.end(copy, { ...outline, tables }, entries, change);
  }

  private async objectDifference(source: MovingObject, target: MovingObject, change: AddressChange): Promise<string[]> {
    const [here, there] = await Promise.all([source.outline(null), target.outline(null)]);
    const found: string[] = [];
    for (const table of here.tables) {
      if (!there.tables.some(({ name }) => name === table.name)) { found.push(`${table.name} is missing`); continue; }
      if (!await samePages(after => source.rows(table.name, after, true, change), after => target.rows(table.name, after, true))) found.push(table.name);
    }
    if (!await samePages(after => source.entries(after, true), after => target.entries(after, true))) found.push('entries');
    const missing = here.schema.filter(statement => !there.schema.includes(statement)).length;
    if (missing > 0) found.push(counted(missing, 'index', 'indexes'));
    return found;
  }

  private async allFiles(install: Install): Promise<{ files: Map<string, number>; left: number }> {
    const files = new Map<string, number>();
    let left = 0;
    for (let cursor: string | null = null, more = true; more;) {
      const page = await install.files(cursor);
      for (const { key, size } of page.files) files.set(key, size);
      left += page.left;
      cursor = page.cursor;
      more = cursor !== null;
    }
    return { files, left };
  }

  private async copyFiles(): Promise<void> {
    const { from, to, say } = this.options;
    const [here, there] = await Promise.all([this.allFiles(from), this.allFiles(to)]);
    let copied = 0, bytes = 0;
    await eachOf([...here.files], async ([key, size]) => {
      if (there.files.get(key) === size) {
        if (NEVER_CHANGED.test(key)) return;
        const [source, target] = await Promise.all([from.fileMetadata(key), to.fileMetadata(key)]);
        if (source === null || JSON.stringify(source.custom) === JSON.stringify(target?.custom)) return;
      }
      if (await this.copyFile(key)) { copied++; bytes += size; }
    });
    say(`${counted(copied, 'file')} copied (${megabytes(bytes)}), ${counted(here.files.size - copied, 'file')} there already.`);
  }

  /** False for a file that is no longer there, or whose key follows with the vault. */
  private async copyFile(key: string): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        const { metadata, body } = await this.options.from.readFile(key), hash = createHash('sha256');
        const passing = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) { hash.update(chunk); controller.enqueue(chunk); } }));
        const stored = await this.options.to.storeFile(key, metadata, passing);
        if (stored.size !== metadata.size || stored.sha256 !== hash.digest('hex')) throw new MoveError('FILE_DAMAGED', `File ${key} did not arrive as it was read`, true);
        return true;
      } catch (error) {
        if (error instanceof MoveError && (error.code === 'FILE_MISSING' || error.code === 'FILE_KEY_MISSING')) return false;
        if (attempt >= 4 || (error instanceof MoveError && !error.repeat && error.code !== 'FILE_DAMAGED')) throw error;
      }
    }
  }

  private async copyRepositories(): Promise<void> {
    const { from, to, git, say } = this.options, repositories = await from.repositories();
    const failed: string[] = [];
    let carried = 0;
    // One at a time: a large one fills the line and the disk by itself.
    for (const repository of repositories) {
      try { if (await git.carry(repository, from, to) === 'carried') carried++; }
      catch (error) { failed.push(`${repository.name}: ${reasonOf(error)}`); }
    }
    if (failed.length > 0) throw new Error(`These repositories did not arrive whole:\n${failed.map(line => `  ${line}`).join('\n')}`);
    say(`${counted(carried, 'repository', 'repositories')} brought up to date, ${repositories.length - carried} already the same.`);
  }

  /** Opens every object at the new address, which sets the alarms they came with. */
  private async wake({ from, to }: Sides): Promise<void> {
    const objects = await this.options.from.objects(to);
    const waiting: string[] = [];
    await eachOf(objects, async object => {
      const status = await this.options.to.object(object.binding, object.as).status();
      if (status.state !== 'arrived' || status.kind !== 'move') waiting.push(labelOf(object));
    });
    if (waiting.length > 0) throw new Error(`${to.accountUrl} is awake, but the account has not arrived there: ${waiting.sort().join(', ')}. Deploy it asleep again (ACCOUNT_ASLEEP) and run \`move\`.`);
    await eachOf(objects, async ({ binding, as }) => { await this.options.to.object(binding, as).wake(); });
    this.options.say(`The account works at ${to.accountUrl}. ${from.accountUrl} says that it moved. When all is well, deploy both without ACCOUNT_MOVE_KEY.`);
    this.options.say(`Each computer goes on with its checkouts once ~/.config/gitspace/config.json says "apiUrl": "${to.accountUrl}", "accountUrl": "${to.accountUrl}", "relayUrl": "${to.relayUrl}", "handle": "${to.handle}" and its GitSpace has restarted.`);
  }
}

function vaultFirst(objects: readonly MovedObject[]): MovedObject[] {
  return [...objects.filter(({ binding }) => binding === 'CREDENTIALS'), ...objects.filter(({ binding }) => binding !== 'CREDENTIALS')];
}

interface PageMark { digest: string; next: string | null }
type ReadPage = (after: string | null) => Promise<PageMark>;
async function samePages(left: ReadPage, right: ReadPage): Promise<boolean> {
  for (let after: string | null = null; ;) {
    const [here, there]: [PageMark, PageMark] = await Promise.all([left(after), right(after)]);
    if (here.digest !== there.digest || here.next !== there.next) return false;
    if (here.next === null) return true;
    after = here.next;
  }
}
