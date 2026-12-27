import { afterEach, expect, test } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { machine, resetTime, run, workspace, type CheckoutState, type Machine } from './sync-machines.js';

/** Random histories of a workspace on two machines and in the cloud: edits, staged changes, commits, deletions, ignore
 * rules, cloud writes, base-branch updates, lost answers, a lost connection and restarts. Each runs twice: with the
 * cloud as it is, whose versions of a machine's own files are built there, and with one that words its commits
 * otherwise, so the same versions are fetched. Whenever both sides have settled, the two runs hold the same files.
 * `OWN_VERSION_SEEDS=<first>-<last>` runs others than the few of the suite, `OWN_VERSION_STEPS` longer ones. */
const [FIRST = 1, LAST = 3] = (process.env.OWN_VERSION_SEEDS ?? '1-3').split('-').map(Number);
const STEPS = Number(process.env.OWN_VERSION_STEPS ?? 24);

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const TRACKED = ['menu.txt', 'prices.txt', 'src/oven.ts', 'src/flour.ts', 'notes.txt'];
const LINES = Array.from({ length: 12 }, (_, line) => `line ${line}`).join('\n');

/** The files (`mode type blob path`) of what will be committed, what is staged and HEAD. A copy the cloud keeps of a
 * machine's side of a conflict is named after the snapshot, whose id holds the time: that part of its name is left out. */
interface Held { files: string[]; staged: string[]; head: string[]; branch: string }
async function heldIn(repository: string, { worktreeTree, indexTree, headCommit, branch }: Pick<CheckoutState, 'worktreeTree' | 'indexTree' | 'headCommit' | 'branch'>): Promise<Held> {
  const list = async (tree: string | null) => tree === null ? [] : named(await run(repository, 'ls-tree', '-r', tree)).split('\n').sort();
  return { files: await list(worktreeTree), staged: await list(indexTree), head: await list(headCommit), branch };
}
const named = (text: string) => text.replace(/\.gitspace-machine-[0-9a-f]+/gu, '.gitspace-machine');
/** Settled: what the cloud holds, and what each machine that is out of step holds and says. */
interface Settled { cloud: Held & { conflicts: string[] }; stuck: Array<Held & { name: string; says: string }> }
interface Played { settled: Settled[]; own: number; fetchedOwn: number; steps: string[] }

async function play(seed: number, form: 'own' | 'other'): Promise<Played> {
  let random = seed * 2_654_435_761 >>> 0;
  const next = () => {
    random = random + 0x6D2B79F5 >>> 0;
    let value = Math.imul(random ^ random >>> 15, 1 | random);
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value;
    return ((value ^ value >>> 14) >>> 0) / 4_294_967_296;
  };
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  resetTime();
  const { root, cloud, clouds, close } = await workspace({ '.gitignore': '*.env\n', 'menu.txt': `${LINES}\n`, 'prices.txt': `${LINES}\n`, 'src/oven.ts': `${LINES}\n` }, { form });
  const machines: Machine[] = [];
  cleanups.push(async () => { for (const item of machines) await item.stop().catch(() => undefined); await close(); });
  for (const name of ['mina', 'theo']) {
    machines.push(await machine(root, name, clouds));
    await machines.at(-1)!.write('shop.env', `KEY=${name}\n`);
  }
  const steps: string[] = [], settled: Settled[] = [];
  /** What each edit added, and the files a deletion or a base-branch update may have taken edits from. */
  const added: Array<{ path: string; text: string }> = [], replaced = new Set<string>();
  const withLine = (text: string | null, at: number, line: string) => {
    const lines = (text ?? '').split('\n');
    lines.splice(Math.min(lines.length - 1, Math.floor(at * lines.length)), 0, line);
    return lines.join('\n');
  };
  const edit = async (item: Machine, path: string, at: number, text: string) => {
    added.push({ path, text });
    await item.write(path, withLine(await item.read(path).catch(() => null), at, text));
  };
  const attempt = async (work: () => Promise<unknown>) => { await work().catch(() => undefined); };
  const settle = async () => {
    for (const item of machines) Object.assign(item.faults, { answered: null, loseAnswer: false, obtained: null, offline: false });
    for (let round = 0; round < 4; round++) for (const item of machines) { await item.syncNow(); await item.refresh(); }
    const current = cloud.current!, stuck: Settled['stuck'] = [];
    for (const item of machines) {
      const state = await item.state(), says = item.failure();
      expect(await item.read('shop.env'), `seed ${seed} (${form}) ${item.name}'s ignored file`).toBe(`KEY=${item.name}\n`);
      if (says !== null) stuck.push({ name: item.name, says: named(says), ...await heldIn(item.checkout, state) });
      else expect(state, `seed ${seed} (${form}) ${item.name} differs from the cloud and says nothing:\n${steps.join('\n')}`).toEqual({ worktreeTree: current.worktreeTree, indexTree: current.indexTree, headCommit: current.headCommit, branch: current.branch, heldBack: [] });
    }
    settled.push({ cloud: { ...await heldIn(cloud.dir, current), conflicts: (current.conflicts ?? []).map(named) }, stuck });
  };

  for (let step = 1; step <= STEPS; step++) {
    const item = pick(machines), path = pick(TRACKED), other = pick(TRACKED), at = next(), chance = next(), text = `edit ${step}`;
    const act = pick(['edit', 'edit', 'edit', 'edit', 'stage', 'commit', 'delete', 'ignore', 'write', 'write', 'remove', 'base', 'command', 'command', 'alone', 'alone', 'alone', 'notice', 'during', 'during', 'crossed', 'lost', 'offline', 'restart', 'overlook'] as const);
    steps.push(`${step} ${act} ${item.name} ${path}`);
    switch (act) {
      case 'edit': await edit(item, path, at, text); break;
      case 'stage': await attempt(() => run(item.checkout, 'add', '--', path)); break;
      case 'commit': await attempt(() => run(item.checkout, 'commit', '-q', '-a', '-m', text)); break;
      case 'delete': replaced.add(path); await rm(join(item.checkout, path), { force: true }); break;
      case 'ignore': await writeFile(join(item.checkout, '.gitignore'), `*.env\n${chance < 0.5 ? `# ${text}\n` : 'dist/\n'}`); break;
      case 'write': added.push({ path, text }); await cloud.write(path, withLine(await cloud.read(path), at, text)); break;
      case 'remove': if (await cloud.read(path) !== null) { replaced.add(path); await cloud.write(path, null); } break;
      case 'base': replaced.add(path); await cloud.updateBase(path, `${withLine(await cloud.read(path), at, text)}`); break;
      case 'command': await item.bash(); break;
      case 'notice': await item.refresh(); break;
      // One machine works while nothing else happens.
      case 'alone':
        await item.refresh();
        for (const part of ['first', 'second', 'third']) { await edit(item, pick(TRACKED), next(), `${text} ${part}`); await item.bash(); }
        break;
      // The person goes on while the snapshot is under way.
      case 'during':
        await edit(item, path, at, text);
        item.faults.answered = async () => {
          await edit(item, other, chance, `${text} meanwhile`);
          if (chance < 0.4) await attempt(() => run(item.checkout, 'add', '--', other));
          if (chance < 0.2) await attempt(() => run(item.checkout, 'commit', '-q', '-a', '-m', text));
        };
        await item.bash();
        break;
      // The cloud goes on before this machine hears what became of its snapshot.
      case 'crossed':
        await edit(item, path, at, text);
        item.faults.answered = async () => { added.push({ path: other, text: `${text} crossed` }); await cloud.write(other, withLine(await cloud.read(other), chance, `${text} crossed`)); };
        await item.bash();
        break;
      case 'lost':
        await edit(item, path, at, text);
        item.faults.loseAnswer = true;
        await item.bash();
        item.faults.loseAnswer = false;
        break;
      // Without a connection a version built here is in, and one to fetch is not until the connection is back. Then both
      // runs go on from the same point: behind, the next command would sync before it runs too.
      case 'offline':
        await edit(item, path, at, text);
        item.faults.offline = true;
        await item.bash();
        item.faults.offline = false;
        await item.refresh();
        break;
      case 'restart': await item.stop(); await item.start(); break;
      // Git is told to overlook a file edited here: this checkout refuses every version that changes it.
      case 'overlook':
        await attempt(async () => { await run(item.checkout, 'update-index', '--assume-unchanged', '--', path); await edit(item, path, at, text); });
        await cloud.write(path, withLine(await cloud.read(path), chance, `${text} beside it`));
        await item.refresh();
        break;
    }
    for (const each of machines) each.faults.answered = null;
    if (step === STEPS) for (const each of machines) for (const file of TRACKED) await attempt(() => run(each.checkout, 'update-index', '--no-assume-unchanged', '--', file));
    if (step % 8 === 0 || step === STEPS) await settle();
  }

  const everywhere = [await run(cloud.dir, 'grep', '-h', '-e', 'edit', cloud.current!.worktreeTree).catch(() => ''), ...await Promise.all(machines.map(item => run(item.checkout, 'grep', '-h', '--no-index', '-e', 'edit', '--', '.').catch(() => '')))].join('\n').split('\n').map(line => line.trim());
  const lost = added.filter(({ path, text }) => !replaced.has(path) && !everywhere.includes(text));
  expect(lost, `seed ${seed} (${form}) lost edits:\n${steps.join('\n')}`).toEqual([]);
  return { settled, steps, own: machines.reduce((sum, item) => sum + item.own.size, 0), fetchedOwn: machines.reduce((sum, item) => sum + item.fetched.filter(commit => item.own.has(commit)).length, 0) };
}

/** What all of them built and fetched: one alone may have made nothing the cloud took as it was. */
const total = { own: 0, fetchedOwn: 0 };
for (let seed = FIRST; seed <= LAST; seed++) test(`history ${seed}: building a machine's own versions leaves the same files, index and HEAD as fetching them`, async () => {
  const [built, fetched] = [await play(seed, 'own'), await play(seed, 'other')];
  expect(built.steps).toEqual(fetched.steps);
  expect(built.settled, `seed ${seed}:\n${built.steps.join('\n')}`).toEqual(fetched.settled);
  expect(built.fetchedOwn).toBe(0);
  total.own += built.own;
  total.fetchedOwn += fetched.fetchedOwn;
  if (process.env.OWN_VERSION_SEEDS) console.info(`history ${seed}: own ${built.own}, settled ${built.settled.length}, stuck ${built.settled.flatMap(point => point.stuck).length}, conflicts ${built.settled.at(-1)!.cloud.conflicts.length}`);
}, 240_000);
test('the histories had versions to build, which the other form of the cloud had fetched', () => {
  expect(total.own).toBeGreaterThan(0);
  expect(total.fetchedOwn).toBeGreaterThan(0);
});
