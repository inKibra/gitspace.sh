// The Git objects a project's workspaces share on a machine: per repository one bare repository GitSpace fetches into,
// which every checkout borrows from. Commands inside a workspace's boundary read it and can't change it.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ContainedFiles } from '@gitspace/supervisor';

/** Runs git in the store it is given for and returns its output. */
export type StoreGit = (args: string[], stdin?: string) => Promise<string>;

/** Git in `store`, which no workspace can change, so it runs outside every boundary. */
const gitIn = (store: string): StoreGit => async (args, stdin) => {
  const child = Bun.spawn(['git', ...args], { cwd: store, env: process.env, stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
  return stdout.trim();
};

/** Where a project's repository `repoId` keeps the Git objects GitSpace fetched for it on this machine. GitSpace alone
 * writes it, so no workspace can change what another's checkout is made of. */
export function objectStorePath(spacesRoot: string, projectId: string, repoId: string): string {
  return join(objectStoresPath(spacesRoot, projectId), `${repoId}.git`);
}
/** The object stores of a project's repositories. Checkouts there borrow from them for as long as they exist. */
export function objectStoresPath(spacesRoot: string, projectId: string): string { return join(spacesRoot, '.gitspace-objects', projectId); }

async function createStore(store: string, git: StoreGit): Promise<void> {
  await mkdir(store, { recursive: true, mode: 0o700 });
  await git(['init', '--quiet', '--bare']);
  // Checkouts borrow objects no ref of the store names.
  await git(['config', 'gc.auto', '0']);
}

/** Refs a store keeps at the commits it fetched and the tips it was seeded with: later fetches offer them as held. */
const HELD_REFS = 'refs/gitspace/held/', SEED_REFS = 'refs/gitspace/seed/';

/**
 * Gives a new object store the objects of a repository of GitSpace's own on this machine (`seed`, a git directory) as
 * hardlinks, its shallow boundaries, and refs at its tips. Never a checkout: its workspace could have put another
 * project's objects, or links to them, in its place. Refuses one that borrows objects itself (alternates) or lacks some
 * (a partial clone), and fails on another filesystem (`EXDEV`).
 */
async function seedObjectStore(seed: string, store: string, git: StoreGit): Promise<void> {
  if (existsSync(join(seed, 'objects', 'info', 'alternates'))) throw new Error('The seed borrows its objects');
  if (await git(['--git-dir', seed, 'config', '--get', 'extensions.partialClone']).then(() => true, () => false)) throw new Error('The seed is a partial clone');
  const tips = [...new Set((await git(['--git-dir', seed, 'for-each-ref', '--format=%(objectname)'])).split('\n').filter(Boolean))];
  if (!tips.length) throw new Error('The seed holds no commits');
  const pack = join(seed, 'objects', 'pack');
  const packs = (await readdir(pack)).filter(name => !name.startsWith('tmp_') && !name.endsWith('.keep'));
  if (packs.some(name => name.endsWith('.promisor'))) throw new Error('The seed is a partial clone');
  for (const name of packs) await link(join(pack, name), join(store, 'objects', 'pack', name));
  for (const fanout of (await readdir(join(seed, 'objects'))).filter(name => /^[0-9a-f]{2}$/u.test(name))) {
    await mkdir(join(store, 'objects', fanout), { recursive: true });
    for (const name of await readdir(join(seed, 'objects', fanout))) if (!name.startsWith('tmp_')) await link(join(seed, 'objects', fanout, name), join(store, 'objects', fanout, name));
  }
  if (existsSync(join(seed, 'shallow'))) await copyFile(join(seed, 'shallow'), join(store, 'shallow'));
  // `update-ref` refuses a tip whose object did not arrive (the seed repacked while it was read).
  await git(['update-ref', '--stdin'], tips.map((tip, index) => `create ${SEED_REFS}${index} ${tip}\n`).join(''));
}

/** Fills under way, by store: two checkouts of one repository acquired at once fetch its objects once. */
const filling = new Map<string, Promise<void>>();

/** Has `store` hold each of `commits` whole, made and seeded first where it is new. */
export async function fillObjectStore(input: { store: string; seed: string | null; remote: string; commits: readonly string[]; git: StoreGit; signal: AbortSignal }): Promise<void> {
  const { store, git } = input;
  const before = filling.get(store);
  const fill = (async () => {
    await before?.catch(() => undefined);
    input.signal.throwIfAborted();
    if (!existsSync(join(store, 'HEAD'))) {
      await createStore(store, git);
      if (input.seed !== null) {
        try { await seedObjectStore(input.seed, store, git); }
        // What was linked stays, and is whole; the fetch below brings the rest.
        catch (error) { console.warn(JSON.stringify({ event: 'object_store_not_seeded', store, seed: input.seed, error: error instanceof Error ? error.message : String(error) })); }
      }
    }
    const held = new Set((await git(['for-each-ref', '--format=%(objectname)', HELD_REFS])).split('\n'));
    const wanted = [...new Set(input.commits)].filter(commit => !held.has(commit));
    // Artifacts holds recent history only, and a boundary it never recorded makes a full fetch ask for objects it was
    // never sent (HTTP 500, 2026-10-20). Fetch exactly what the checkout uses, each commit without its history. The
    // assigned commit is fetched by id, not through its ref: the workspace may checkpoint again between the assignment
    // and this fetch, moving the ref past it, and the newer state arrives through sync once the checkout is up.
    if (wanted.length) await git(['fetch', '--quiet', '--depth', '1', '--update-shallow', '--no-tags', '--no-write-fetch-head', input.remote, ...wanted.map(commit => `+${commit}:${HELD_REFS}${commit}`)]);
  })();
  filling.set(store, fill);
  try { await fill; } finally { if (filling.get(store) === fill) filling.delete(store); }
}

/** The commits a repository holds without their parents. */
export async function shallowBoundaries(gitDirectory: string): Promise<Set<string>> {
  const path = join(gitDirectory, 'shallow');
  return new Set(existsSync(path) ? (await readFile(path, 'utf8')).split('\n').filter(Boolean) : []);
}

/** Moves under way or done in this process, by checkout. */
const moves = new Map<string, Promise<void>>();

/**
 * Once for each checkout: moves the packs it shares with others as hardlinks into `store`, borrows from there, and gives
 * it its own copy of each loose object it shares. Checkouts acquired before stores existed were linked to one another,
 * so a command in one could change what another is made of. A pack enters the store only once Git verified it, and
 * nothing does after a checkout was looked at once: from then on its links are its own workspace's. While `busy`,
 * nothing is moved, and the next machine process tries again.
 */
export function moveLinkedObjects(input: { checkout: string; store: string; busy: () => Promise<boolean> }): Promise<void> {
  const known = moves.get(input.checkout);
  if (known) return known;
  const move = moveOnce(input).catch((error: unknown) => {
    console.warn(JSON.stringify({ event: 'linked_objects_not_moved', checkout: input.checkout, error: error instanceof Error ? error.message : String(error) }));
  });
  moves.set(input.checkout, move);
  return move;
}

async function moveOnce({ checkout, store, busy }: Parameters<typeof moveLinkedObjects>[0]): Promise<void> {
  const git = gitIn(store);
  const marks = join(dirname(store), 'moved');
  const mark = join(marks, createHash('sha256').update(checkout).digest('hex'));
  if (existsSync(mark)) return;
  const files = new ContainedFiles(join(checkout, '.git'));
  // Still to be acquired: it will borrow from the start, and its links will be its own.
  if (!await files.exists('objects/pack')) { await markMoved(marks, mark, checkout); return; }
  const linked = async (folder: string) => (await Promise.all((await files.list(folder)).filter(entry => entry.isFile()).map(async entry => {
    const path = `${folder}/${entry.name}`;
    return (await files.lstat(path)).nlink > 1 ? [path] : [];
  }))).flat();
  const packed = await linked('objects/pack');
  const loose = (await Promise.all((await files.list('objects')).filter(entry => entry.isDirectory() && /^[0-9a-f]{2}$/u.test(entry.name)).map(entry => linked(`objects/${entry.name}`)))).flat();
  if ((packed.length || loose.length) && await busy()) return;
  const packs = packed.filter(path => /\/pack-[0-9a-f]{40}\.pack$/u.test(path)).map(path => path.slice(0, -'.pack'.length)).filter(path => packed.includes(`${path}.idx`));
  if (packs.length) {
    await createStore(store, git);
    const started = Date.now();
    const staging = await mkdtemp(join(dirname(store), 'moving-'));
    try {
      for (const pack of packs) {
        const name = pack.slice('objects/pack/'.length);
        const kept = join(store, 'objects', 'pack', name);
        if (!existsSync(`${kept}.idx`)) {
          for (const part of ['.pack', '.idx']) await files.linkTo(`${pack}${part}`, join(staging, `${name}${part}`));
          await git(['verify-pack', join(staging, `${name}.idx`)]);
          // Git finds a pack by its index.
          for (const part of ['.pack', '.idx']) await rename(join(staging, `${name}${part}`), `${kept}${part}`);
        }
      }
      await borrowFrom(files, store);
      for (const pack of packs) for (const path of packed.filter(path => path.startsWith(`${pack}.`)).toSorted()) await files.remove(path);
    } finally { await rm(staging, { recursive: true, force: true }); }
    console.log(JSON.stringify({ event: 'linked_objects_moved', checkout, store, packs: packs.length, ms: Date.now() - started }));
  }
  for (const path of loose) await files.write(path, await files.read(path), { mode: 0o444 });
  await markMoved(marks, mark, checkout);
}
async function markMoved(marks: string, mark: string, checkout: string): Promise<void> {
  await mkdir(marks, { recursive: true, mode: 0o700 });
  await writeFile(mark, `${checkout}\n`);
}

/** Adds `store` to what the repository whose git directory is `files` borrows from. */
async function borrowFrom(files: ContainedFiles, store: string): Promise<void> {
  const objects = join(store, 'objects');
  const before = await files.exists('objects/info/alternates') ? await files.readText('objects/info/alternates') : '';
  if (!before.split('\n').includes(objects)) await files.write('objects/info/alternates', `${objects}\n${before}`);
}
