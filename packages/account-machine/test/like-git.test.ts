// GitSpace makes some of what Git does itself, so that a workspace's own Git never holds a token and GitSpace's never
// opens what a workspace wrote: it sends pushes, and puts new checkouts together. Each is compared here with Git itself on
// repositories that are odd and real. The server is as strict as Artifacts, which answers a push that names a shallow
// commit twice with nothing.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { ArtifactsGitRemote } from '../src/artifacts-git-remote.js';
import { createGitIntermediateCheckpoint, restoreGitIntermediateCheckpoint, type GitIntermediateCheckpoint } from '../src/git-checkpoint.js';
import { acquireCheckout } from '../../runtime-machine/src/artifactfs.js';
import { gitBackend, redirectArtifacts, restoreGitConfiguration } from './artifacts-redirect.js';

const MAYA = { GIT_AUTHOR_NAME: 'Maya', GIT_AUTHOR_EMAIL: 'maya@crumbco.example', GIT_COMMITTER_NAME: 'Maya', GIT_COMMITTER_EMAIL: 'maya@crumbco.example' };
function tried(cwd: string, args: string[], env: Record<string, string> = {}, input?: string): { code: number; output: string; error: string } {
  const { exitCode, stdout, stderr } = Bun.spawnSync(['git', ...args], { cwd, env: { ...Bun.env, ...MAYA, ...env }, stdin: input === undefined ? 'ignore' : Buffer.from(input) });
  return { code: exitCode, output: stdout.toString().trim(), error: stderr.toString() };
}
function git(cwd: string, ...args: string[]): string {
  const { code, output, error } = tried(cwd, args);
  if (code !== 0) throw new Error(`git ${args.join(' ')}: ${error}`);
  return output;
}

/** What one push said: the commits it named as shallow, the refs it moved, and how many objects its pack holds. */
interface Push { shallow: string[]; updates: string[]; objects: number }
function readPush(body: Uint8Array): Push {
  const text = new TextDecoder('latin1').decode(body), said: Push = { shallow: [], updates: [], objects: 0 };
  let at = 0;
  for (let size = -1; size !== 0; at += Math.max(size, 4)) {
    size = Number.parseInt(text.slice(at, at + 4), 16);
    const line = new TextDecoder().decode(body.subarray(at + 4, at + size)).split('\0')[0]?.trimEnd() ?? '';
    if (line.startsWith('shallow ')) said.shallow.push(line.slice('shallow '.length));
    else if (size > 0) said.updates.push(line);
  }
  // `PACK`, a version, a number of objects.
  if (text.slice(at, at + 4) === 'PACK') said.objects = new DataView(body.buffer, body.byteOffset + at + 8, 4).getUint32(0);
  return said;
}

/** `busy`: how many of the next pushes the server can't take just now. */
let root: string, server: Bun.Server<undefined>, pushes: Push[] = [], busy = 0;
const folders: string[] = [];
const ADDRESS = 'https://artifacts.invalid/repository';
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'like-git-'));
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', maxRequestBodySize: 512 * 1024 * 1024, async fetch(request) {
    if (!new URL(request.url).pathname.endsWith('/git-receive-pack')) return gitBackend(root, request);
    const body = new Uint8Array(await request.arrayBuffer()), said = readPush(body);
    // Git asks once with an empty request before it sends much.
    if (said.updates.length) {
      pushes.push(said);
      if (busy > 0) { busy--; return new Response('busy', { status: 503 }); }
      if (new Set(said.shallow).size !== said.shallow.length) return new Response('', { headers: { 'content-type': 'application/x-git-receive-pack-result' } });
    }
    return gitBackend(root, new Request(request.url, { method: 'POST', headers: request.headers, body }));
  } });
});
afterEach(async () => { restoreGitConfiguration(); for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true }); });
afterAll(async () => { await server.stop(true); await rm(root, { recursive: true, force: true }); });

/** A cloud repository at `name`, as Artifacts serves one. */
function cloud(name: string): { path: string; url: string } {
  const path = join(root, name);
  git(root, 'init', '--quiet', '--bare', path);
  for (const [key, value] of [['http.receivepack', 'true'], ['receive.shallowUpdate', 'true'], ['uploadpack.allowAnySHA1InWant', 'true'], ['gc.auto', '0']] as const) git(path, 'config', key, value);
  folders.push(path);
  return { path, url: `http://127.0.0.1:${server.port}/${name}` };
}
async function folder(purpose: string): Promise<string> {
  const path = await mkdtemp(join(root, `${purpose}-`));
  folders.push(path);
  return path;
}
async function commit(checkout: string, name: string, content: string | Uint8Array): Promise<string> {
  await writeFile(join(checkout, name), content);
  git(checkout, 'add', '-A');
  git(checkout, 'commit', '--quiet', '-m', name);
  return git(checkout, 'rev-parse', 'HEAD');
}
const remote = () => new ArtifactsGitRemote({ credentials: async () => ({ remote: ADDRESS, plaintext: 'offline', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }) });
const binding = { projectId: 'crumb-co', repository: 'storefront' };
/** Everything a repository holds: its refs, its shallow commits, and the id of every object. */
const contents = async (path: string) => ({
  refs: git(path, 'for-each-ref', '--format=%(refname) %(objectname)'),
  shallow: (await readFile(join(path, 'shallow'), 'utf8').catch(() => '')).split('\n').filter(Boolean).toSorted(),
  objects: git(path, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)'),
});

/** A repository to push from. `held`: what the cloud has at the start, by ref, each commit alone or, `whole`, with its
 * history. `linked`: what the cloud last accepted, which the push goes on from with its history; otherwise it starts at
 * the pushed commit alone. */
interface Kind { commit: string; held?: Record<string, string>; whole?: boolean; linked?: string; ref?: string }
const CHECKPOINT = 'refs/gitspace/checkpoints/storefront';
const kinds: Record<string, (checkout: string) => Promise<Kind>> = {
  'one commit': async checkout => ({ commit: await commit(checkout, 'prices.txt', 'rye 4') }),
  'a history going on from what the cloud holds': async checkout => {
    const first = await commit(checkout, 'prices.txt', 'rye 4');
    await commit(checkout, 'prices.txt', 'rye 5');
    return { commit: await commit(checkout, 'costs.txt', 'flour 1'), held: { [CHECKPOINT]: first }, linked: first };
  },
  'a shallow clone': async checkout => shallow(checkout),
  'a shallow clone that names its boundary four times': async checkout => {
    const kind = await shallow(checkout), file = join(checkout, '.git/shallow'), line = await readFile(file, 'utf8');
    await appendFile(file, line.repeat(3));
    return kind;
  },
  'several shallow boundaries, merged': async checkout => {
    const kind = await shallow(checkout), origin = await folder('origin');
    git(origin, 'init', '--quiet', '-b', 'main');
    await commit(origin, 'ovens.txt', 'one');
    await commit(origin, 'ovens.txt', 'two');
    git(checkout, 'fetch', '--quiet', '--depth', '1', `file://${origin}`, 'main');
    git(checkout, 'merge', '--quiet', '--allow-unrelated-histories', '-m', 'Ovens', 'FETCH_HEAD');
    return { ...kind, commit: git(checkout, 'rev-parse', 'HEAD') };
  },
  'an empty commit': async checkout => { git(checkout, 'commit', '--quiet', '--allow-empty', '-m', 'Nothing yet'); return { commit: git(checkout, 'rev-parse', 'HEAD') }; },
  'thousands of refs, here and in the cloud': async checkout => {
    const first = await commit(checkout, 'prices.txt', 'rye 4');
    const names = Array.from({ length: 4000 }, (_, index) => `create refs/heads/order-${index} ${first}\n`).join('');
    if (tried(checkout, ['update-ref', '--stdin'], {}, names).code) throw new Error('refs');
    git(checkout, 'pack-refs', '--all');
    return { commit: await commit(checkout, 'prices.txt', 'rye 5'), held: Object.fromEntries([[CHECKPOINT, first], ...Array.from({ length: 1500 }, (_, index) => [`refs/heads/order-${index}`, first])]), linked: first };
  },
  'a pack of 60 MB': async checkout => {
    for (const name of ['a', 'b', 'c']) await writeFile(join(checkout, `${name}.bin`), randomBytes(20_000_000));
    return { commit: await commit(checkout, 'prices.txt', 'rye 4') };
  },
  'a rewritten branch, when what the cloud last accepted isn’t known': async checkout => {
    const first = await commit(checkout, 'prices.txt', 'rye 4'), replaced = await commit(checkout, 'prices.txt', 'rye 5');
    git(checkout, 'reset', '--quiet', '--hard', first);
    return { commit: await commit(checkout, 'prices.txt', 'rye 6'), held: { [CHECKPOINT]: replaced } };
  },
  'an amended branch': async checkout => {
    await commit(checkout, 'prices.txt', 'rye 4');
    const replaced = await commit(checkout, 'prices.txt', 'rye 5');
    git(checkout, 'commit', '--quiet', '--amend', '-m', 'Dearer rye');
    return { commit: git(checkout, 'rev-parse', 'HEAD'), held: { [CHECKPOINT]: replaced }, whole: true, linked: replaced };
  },
  'a branch rebased onto a base that moved, with commits the cloud lacks': async checkout => {
    await commit(checkout, 'menu.txt', 'rye');
    git(checkout, 'checkout', '--quiet', '-b', 'prices');
    const before = await commit(checkout, 'prices.txt', '480');
    git(checkout, 'checkout', '--quiet', 'main');
    for (const flour of ['spelt', 'oat', 'corn']) await commit(checkout, 'menu.txt', flour);
    git(checkout, 'checkout', '--quiet', 'prices');
    git(checkout, 'rebase', '--quiet', 'main');
    return { commit: git(checkout, 'rev-parse', 'HEAD'), held: { [CHECKPOINT]: before }, whole: true, linked: before };
  },
  'a submodule': async checkout => {
    await writeFile(join(checkout, '.gitmodules'), '[submodule "recipes"]\n\tpath = recipes\n\turl = https://git.example/recipes.git\n');
    git(checkout, 'update-index', '--add', '--cacheinfo', `160000,${'c'.repeat(40)},recipes`);
    git(checkout, 'add', '.gitmodules');
    git(checkout, 'commit', '--quiet', '-m', 'Recipes');
    return { commit: git(checkout, 'rev-parse', 'HEAD') };
  },
  'a detached HEAD': async checkout => {
    const first = await commit(checkout, 'prices.txt', 'rye 4');
    git(checkout, 'checkout', '--quiet', '--detach');
    return { commit: await commit(checkout, 'prices.txt', 'rye 5'), held: { [CHECKPOINT]: first }, linked: first };
  },
  'a merge under way': async checkout => {
    const first = await conflict(checkout);
    return { commit: git(checkout, 'rev-parse', 'HEAD'), held: { [CHECKPOINT]: first }, linked: first };
  },
  'a merge of three branches': async checkout => {
    const first = await commit(checkout, 'prices.txt', 'rye 4');
    for (const name of ['spelt', 'oat', 'corn']) { git(checkout, 'checkout', '--quiet', '-b', name, first); await commit(checkout, `${name}.txt`, name); }
    git(checkout, 'checkout', '--quiet', 'main');
    git(checkout, 'merge', '--quiet', '-m', 'All three', 'spelt', 'oat', 'corn');
    return { commit: git(checkout, 'rev-parse', 'HEAD'), held: { [CHECKPOINT]: first }, linked: first };
  },
  'objects borrowed from another repository': async checkout => {
    const store = await folder('store');
    git(store, 'init', '--quiet', '-b', 'main');
    const first = await commit(store, 'prices.txt', 'rye 4');
    await writeFile(join(checkout, '.git/objects/info/alternates'), `${join(store, '.git/objects')}\n`);
    git(checkout, 'reset', '--quiet', '--hard', first);
    return { commit: await commit(checkout, 'prices.txt', 'rye 5'), held: { 'refs/heads/main': first } };
  },
  'a replaced commit': async checkout => {
    const first = await commit(checkout, 'prices.txt', 'rye 4'), second = await commit(checkout, 'prices.txt', 'rye 5');
    git(checkout, 'replace', first, git(checkout, 'commit-tree', '-m', 'Another first', `${second}^{tree}`));
    return { commit: second };
  },
  'a branch with a wide space and letters of any script in its name': async checkout => ({ commit: await commit(checkout, 'prices.txt', 'rye 4'), ref: 'refs/heads/パン\u3000屋/brød-ü' }),
};
async function shallow(checkout: string): Promise<Kind> {
  const origin = await folder('origin');
  git(origin, 'init', '--quiet', '-b', 'main');
  await commit(origin, 'prices.txt', 'rye 4');
  await commit(origin, 'prices.txt', 'rye 5');
  git(checkout, 'fetch', '--quiet', '--depth', '1', `file://${origin}`, 'main');
  git(checkout, 'reset', '--quiet', '--hard', 'FETCH_HEAD');
  const tip = git(checkout, 'rev-parse', 'HEAD');
  return { commit: await commit(checkout, 'costs.txt', 'flour 1'), held: { [CHECKPOINT]: tip }, linked: tip };
}
/** Leaves a merge with a conflict under way, and answers the commit both sides began at. */
async function conflict(checkout: string): Promise<string> {
  const first = await commit(checkout, 'prices.txt', 'rye 4\n');
  git(checkout, 'checkout', '--quiet', '-b', 'dearer');
  await commit(checkout, 'prices.txt', 'rye 6\n');
  git(checkout, 'checkout', '--quiet', 'main');
  await commit(checkout, 'prices.txt', 'rye 5\n');
  if (tried(checkout, ['merge', 'dearer']).code === 0) throw new Error('The merge has no conflict');
  return first;
}

describe('a push says and sends what Git’s own would', () => {
  for (const [name, make] of Object.entries(kinds)) it(name, async () => {
    const checkout = await folder('checkout'), ours = cloud('ours.git'), theirs = cloud('theirs.git');
    git(checkout, 'init', '--quiet', '-b', 'main');
    const { commit: tip, held = {}, whole = false, linked, ref = CHECKPOINT } = await make(checkout);
    // What the cloud holds already: each commit alone, as GitSpace sends a first one, or with its history (`whole`).
    for (const { path } of [ours, theirs]) {
      const seed = await folder('seed');
      git(seed, 'init', '--quiet', '--bare');
      for (const oid of new Set(Object.values(held))) git(seed, 'fetch', '--quiet', ...whole ? [] : ['--depth', '1'], '--no-tags', '--update-shallow', `file://${checkout}`, oid);
      await rm(join(path, 'objects'), { recursive: true });
      await rename(join(seed, 'objects'), join(path, 'objects'));
      await rename(join(seed, 'shallow'), join(path, 'shallow')).catch(() => undefined);
      if (tried(path, ['update-ref', '--stdin'], {}, Object.entries(held).map(([at, oid]) => `create ${at} ${oid}\n`).join('')).code) throw new Error('The cloud’s refs');
    }
    expect(await contents(ours.path)).toEqual(await contents(theirs.path));
    const before = { status: tried(checkout, ['status', '--porcelain=v2']).output, refs: git(checkout, 'for-each-ref'), shallow: await readFile(join(checkout, '.git/shallow'), 'utf8').catch(() => '') };

    redirectArtifacts(ours.url, ADDRESS);
    pushes = [];
    const from = remote();
    if (ref === CHECKPOINT) {
      git(checkout, 'update-ref', CHECKPOINT, tip);
      await from.publishCheckpoint({ repositoryPath: checkout, binding, checkpointRef: CHECKPOINT, headCommit: tip, remoteHead: linked ?? null });
      git(checkout, 'update-ref', '-d', CHECKPOINT);
    } else await from.publishRef({ repositoryPath: checkout, binding, ref, commit: tip });
    const [sent, ...more] = pushes.splice(0);
    expect(more).toEqual([]);

    // Git's own, told the same shallow commits where GitSpace chose them.
    const told = linked === undefined && sent ? { GIT_SHALLOW_FILE: join(await folder('told'), 'shallow') } : {};
    if (told.GIT_SHALLOW_FILE) await writeFile(told.GIT_SHALLOW_FILE, (sent?.shallow ?? []).map(oid => `${oid}\n`).join(''));
    // Not in this thread's way: the server it talks to runs here.
    const pushing = Bun.spawn(['git', 'push', '--quiet', '--force', theirs.url, `${tip}:${ref}`], { cwd: checkout, env: { ...Bun.env, GIT_NO_REPLACE_OBJECTS: '1', ...told }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    const [code, error] = await Promise.all([pushing.exited, new Response(pushing.stderr).text()]);
    expect(code, error).toBe(0);
    const [asGit] = pushes;
    const said = (push: Push | undefined) => push && { updates: push.updates, shallow: push.shallow.toSorted() };
    expect(said(sent)).toEqual(said(asGit));
    // Git sends some files the cloud has again, unless its history is shallow. What is there afterwards is the same.
    expect(sent?.objects).toBeLessThanOrEqual(asGit?.objects ?? 0);
    expect(await contents(ours.path)).toEqual(await contents(theirs.path));
    expect(git(ours.path, 'rev-parse', ref)).toBe(tip);
    // The workspace's own repository is as it was.
    expect({ status: tried(checkout, ['status', '--porcelain=v2']).output, refs: git(checkout, 'for-each-ref'), shallow: await readFile(join(checkout, '.git/shallow'), 'utf8').catch(() => '') }).toEqual(before);
  }, 120_000);
});

describe('a rewritten branch and the base it left', () => {
  const publish = async (checkout: string, headCommit: string, remoteHead: string | null) => {
    git(checkout, 'update-ref', CHECKPOINT, headCommit);
    await remote().publishCheckpoint({ repositoryPath: checkout, binding, checkpointRef: CHECKPOINT, headCommit, remoteHead });
  };
  /** A branch of two commits off a base with a history, and that base with a commit more. */
  const branched = async () => {
    const checkout = await folder('checkout'), there = cloud('ours.git');
    redirectArtifacts(there.url, ADDRESS);
    git(checkout, 'init', '--quiet', '-b', 'main');
    await commit(checkout, 'menu.txt', 'wheat');
    const base = await commit(checkout, 'menu.txt', 'rye');
    git(checkout, 'checkout', '--quiet', '-b', 'prices');
    await commit(checkout, 'prices.txt', '480');
    const before = await commit(checkout, 'hours.txt', '9 to 5');
    git(checkout, 'checkout', '--quiet', 'main');
    const moved = await commit(checkout, 'menu.txt', 'rye and spelt');
    git(checkout, 'checkout', '--quiet', 'prices');
    return { checkout, there, base, before, moved };
  };
  const names = (path: string, base: string) => git(path, 'log', '--format=%s', CHECKPOINT, '--not', base).split('\n');

  it('stay linked in the cloud when it is rebased and when it is amended', async () => {
    const { checkout, there, base, before, moved } = await branched();
    await publish(checkout, base, null);
    await publish(checkout, before, base);
    git(checkout, 'rebase', '--quiet', 'main');
    const rebased = git(checkout, 'rev-parse', 'HEAD');
    await publish(checkout, rebased, before);
    expect(git(there.path, 'merge-base', CHECKPOINT, moved)).toBe(moved);
    expect(names(there.path, base)).toEqual(['hours.txt', 'prices.txt', 'menu.txt']);
    git(checkout, 'commit', '--quiet', '--amend', '-m', 'opening hours');
    await publish(checkout, git(checkout, 'rev-parse', 'HEAD'), rebased);
    expect(git(there.path, 'merge-base', CHECKPOINT, moved)).toBe(moved);
    expect(names(there.path, base)).toEqual(['opening hours', 'prices.txt', 'menu.txt']);
  }, 120_000);

  it('are linked again in a cloud that holds the old commit without its history', async () => {
    const { checkout, there, before, moved } = await branched();
    await publish(checkout, before, null);
    git(checkout, 'rebase', '--quiet', 'main');
    const rebased = git(checkout, 'rev-parse', 'HEAD');
    pushes = [];
    await publish(checkout, rebased, before);
    // Git leaves out what the old commit's history holds, which this cloud lacks, also when it sends whole objects. The
    // third push says that this history ends there, and brings the rest.
    expect(pushes.map(({ shallow }) => shallow)).toEqual([[], [], [before]]);
    expect(git(there.path, 'merge-base', CHECKPOINT, moved)).toBe(moved);
    expect(names(there.path, before)).toEqual(['hours.txt', 'prices.txt', 'menu.txt', 'menu.txt', 'menu.txt']);
    const next = await commit(checkout, 'costs.txt', 'flour 1');
    pushes = [];
    await publish(checkout, next, rebased);
    expect(pushes).toMatchObject([{ shallow: [], objects: 3 }]);
    expect(tried(there.path, ['fsck', '--connectivity-only', '--no-dangling'])).toMatchObject({ code: 0 });
  }, 120_000);

  it.each([
    ['more than a thousand commits', async (checkout: string) => {
      const commits = Array.from({ length: 1_002 }, (_, index) => `commit refs/heads/long\ncommitter Maya <maya@crumbco.example> ${index + 1} +0000\ndata 3\nday\n${index ? '' : 'from refs/heads/prices^0\n'}\n`);
      expect(tried(checkout, ['fast-import', '--quiet'], {}, commits.join(''))).toMatchObject({ code: 0 });
      git(checkout, 'reset', '--quiet', '--hard', 'long');
    }],
    ['a file the cloud cannot store', async (checkout: string) => {
      await commit(checkout, 'oven.mov', randomBytes(33_000_000));
      await rm(join(checkout, 'oven.mov'));
      await commit(checkout, 'menu.txt', 'without the film');
    }],
  ])('are not linked again where that takes %s: the new head goes alone, and later commits go on from it', async (_what, make) => {
    const { checkout, there } = await branched();
    await make(checkout);
    const before = await commit(checkout, 'hours.txt', '9 to 6');
    await publish(checkout, before, null);
    git(checkout, 'commit', '--quiet', '--amend', '-m', 'opening hours');
    const amended = git(checkout, 'rev-parse', 'HEAD');
    pushes = [];
    await publish(checkout, amended, before);
    expect(pushes.map(({ shallow }) => shallow)).toEqual([[], [], [amended]]);
    await publish(checkout, await commit(checkout, 'costs.txt', 'flour 1'), amended);
    expect(names(there.path, amended)).toEqual(['costs.txt']);
    expect(tried(there.path, ['fsck', '--connectivity-only', '--no-dangling'])).toMatchObject({ code: 0 });
  }, 120_000);

  it('arrive whole when the rewritten branch got two new commits between two saves', async () => {
    const { checkout, there, base, before, moved } = await branched();
    await publish(checkout, base, null);
    await publish(checkout, before, base);
    git(checkout, 'rebase', '--quiet', 'main');
    await commit(checkout, 'costs.txt', 'flour 1');
    const head = await commit(checkout, 'oven.txt', '230 degrees');
    pushes = [];
    await publish(checkout, head, before);
    expect(pushes.map(({ shallow }) => shallow)).toEqual([[]]);
    expect(names(there.path, base)).toEqual(['oven.txt', 'costs.txt', 'hours.txt', 'prices.txt', 'menu.txt']);
    expect(git(there.path, 'merge-base', CHECKPOINT, moved)).toBe(moved);
    expect(git(there.path, 'show', `${CHECKPOINT}~1:costs.txt`)).toBe('flour 1');
    expect(tried(there.path, ['fsck', '--connectivity-only', '--no-dangling'])).toMatchObject({ code: 0 });
  }, 120_000);

  it('are not given up when the cloud can’t answer for a moment', async () => {
    const { checkout, there, base, before, moved } = await branched();
    await publish(checkout, base, null);
    await publish(checkout, before, base);
    git(checkout, 'rebase', '--quiet', 'main');
    const rebased = git(checkout, 'rev-parse', 'HEAD');
    pushes = [];
    busy = 1;
    await expect(publish(checkout, rebased, before)).rejects.toThrow('503');
    expect(pushes).toHaveLength(1);
    expect(git(there.path, 'rev-parse', CHECKPOINT)).toBe(before);
    await publish(checkout, rebased, before);
    expect(git(there.path, 'merge-base', CHECKPOINT, moved)).toBe(moved);
  }, 120_000);

  it('get what an earlier release left out as Git’s own push would send it', async () => {
    const { checkout, there, base, before } = await branched(), theirs = cloud('theirs.git');
    const left = git(checkout, 'rev-parse', `${before}^`), cut = { GIT_SHALLOW_FILE: join(await folder('told'), 'shallow') };
    await writeFile(cut.GIT_SHALLOW_FILE, `${before}\n`);
    for (const { path } of [there, theirs]) {
      git(checkout, 'push', '--quiet', path, `${base}:refs/heads/main`);
      expect(tried(checkout, ['push', '--quiet', path, `${before}:${CHECKPOINT}`], cut)).toMatchObject({ code: 0 });
    }
    pushes = [];
    expect(await remote().linkHistory({ repositoryPath: checkout, binding, workspaceId: 'prices', head: before, missing: [left] })).toBe('sent');
    const pushing = Bun.spawn(['git', 'push', '--quiet', theirs.url, `${left}:refs/gitspace/spaces/prices/history/${left}`], { cwd: checkout, env: { ...Bun.env, ...cut }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    expect(await pushing.exited, await new Response(pushing.stderr).text()).toBe(0);
    const [sent, asGit, ...more] = pushes;
    expect(more).toEqual([]);
    expect(sent).toEqual(asGit);
    expect(await contents(there.path)).toEqual(await contents(theirs.path));
  }, 120_000);
});

it('a save of a checkout with its whole history sends what changed since the last one, not every uncommitted file again', async () => {
  const checkout = await folder('checkout'), there = cloud('ours.git');
  redirectArtifacts(there.url, ADDRESS);
  git(checkout, 'init', '--quiet', '-b', 'main');
  await commit(checkout, 'menu.txt', 'wheat');
  const headCommit = await commit(checkout, 'menu.txt', 'rye');
  const save = async (remoteHead: string | null) => {
    const env = { GIT_INDEX_FILE: join(checkout, '.git/save') };
    tried(checkout, ['add', '-A'], env);
    git(checkout, 'update-ref', CHECKPOINT, git(checkout, 'commit-tree', tried(checkout, ['write-tree'], env).output, '-p', headCommit, '-m', 'save'));
    pushes = [];
    await remote().publishCheckpoint({ repositoryPath: checkout, binding, checkpointRef: CHECKPOINT, headCommit, remoteHead });
    return pushes.map(({ objects }) => objects);
  };
  await mkdir(join(checkout, 'orders'));
  for (let order = 0; order < 200; order++) await writeFile(join(checkout, `orders/${order}.txt`), `loaf ${order}`);
  // The commit, its two trees and the menu, HEAD's commit and tree, and the orders.
  expect((await save(null))[0]).toBeGreaterThan(200);
  await writeFile(join(checkout, 'orders/7.txt'), 'two loaves');
  // The commit, its two trees and the changed order.
  expect(await save(headCommit)).toEqual([4]);
  expect(git(there.path, 'show', `${CHECKPOINT}:orders/7.txt`)).toBe('two loaves');
  expect(tried(there.path, ['fsck', '--connectivity-only', '--no-dangling'])).toMatchObject({ code: 0 });
}, 120_000);

/** Every file of a checkout but Git's own: where a link leads, or the contents and whether it can be run. */
async function files(checkout: string): Promise<Record<string, string>> {
  const entries = (await readdir(checkout, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile() || entry.isSymbolicLink()).map(entry => ({ path: join(entry.parentPath, entry.name), link: entry.isSymbolicLink() })).filter(({ path }) => !relative(checkout, path).startsWith('.git/'));
  return Object.fromEntries(await Promise.all(entries.toSorted((left, right) => left.path < right.path ? -1 : 1).map(async ({ path, link }) => [
    relative(checkout, path), link ? `-> ${await readlink(path)}` : `${(await stat(path)).mode & 0o111 ? 'runs ' : ''}${Bun.hash(await readFile(path)).toString(16)}`,
  ] as const)));
}

/** A workspace's state to send, and the branch it is on. */
const states: Record<string, (checkout: string) => Promise<void>> = {
  'a new workspace, where nothing was changed': async checkout => { await commit(checkout, 'prices.txt', 'rye 4\n'); },
  'staged, changed and new files': async checkout => {
    await commit(checkout, 'prices.txt', 'rye 4\n');
    await writeFile(join(checkout, 'costs.txt'), 'staged\n');
    git(checkout, 'add', 'costs.txt');
    await writeFile(join(checkout, 'costs.txt'), 'changed after\n');
    await mkdir(join(checkout, 'recettes d’été'));
    await writeFile(join(checkout, 'recettes d’été/crème brûlée.md'), 'new\n');
  },
  'a shallow history': async checkout => { await shallow(checkout); await writeFile(join(checkout, 'prices.txt'), 'rye 7\n'); },
  'nothing committed yet': async checkout => { await writeFile(join(checkout, 'prices.txt'), 'rye 4\n'); git(checkout, 'add', '.'); await writeFile(join(checkout, 'later.txt'), 'x\n'); },
  'an empty commit': async checkout => { git(checkout, 'commit', '--quiet', '--allow-empty', '-m', 'Nothing yet'); },
  'a merge whose conflict is resolved, not committed': async checkout => { await conflict(checkout); await writeFile(join(checkout, 'prices.txt'), 'rye 5.50\n'); git(checkout, 'add', 'prices.txt'); },
  'a submodule': async checkout => {
    git(checkout, 'update-index', '--add', '--cacheinfo', `160000,${'c'.repeat(40)},recipes`);
    git(checkout, 'commit', '--quiet', '-m', 'Recipes');
    await mkdir(join(checkout, 'recipes'));
    await writeFile(join(checkout, 'prices.txt'), 'rye 4\n');
  },
  'thousands of refs': async checkout => {
    const first = await commit(checkout, 'prices.txt', 'rye 4\n');
    if (tried(checkout, ['update-ref', '--stdin'], {}, Array.from({ length: 4000 }, (_, index) => `create refs/heads/order-${index} ${first}\n`).join('')).code) throw new Error('refs');
    await writeFile(join(checkout, 'costs.txt'), 'flour 1\n');
  },
  'an index in two files of version 4, with a file added by name only': async checkout => {
    await commit(checkout, 'prices.txt', 'rye 4\n');
    git(checkout, 'config', 'core.splitIndex', 'true');
    git(checkout, 'update-index', '--index-version', '4', '--split-index');
    await writeFile(join(checkout, 'costs.txt'), 'flour 1\n');
    git(checkout, 'add', 'costs.txt');
    await writeFile(join(checkout, 'later.txt'), 'x\n');
    git(checkout, 'add', '--intent-to-add', 'later.txt');
  },
  'links, programs, line ends and names of every kind': async checkout => {
    await writeFile(join(checkout, '.gitattributes'), '*.bat eol=crlf\n');
    await writeFile(join(checkout, 'open.bat'), 'echo open\r\n');
    await writeFile(join(checkout, 'bake.sh'), '#!/bin/sh\necho baked\n', { mode: 0o755 });
    await symlink('nowhere/at all', join(checkout, 'a link'));
    await commit(checkout, 'prices.txt', 'rye 4\n');
    for (const name of ['two\nlines', 'tab\there', '"quoted"', '-dash', ':(glob)*', 'back\\slash', 'été', 'パン.txt']) await writeFile(join(checkout, name), `${name}\n`);
    git(checkout, 'add', '--', './-dash');
    await chmod(join(checkout, 'prices.txt'), 0o755);
  },
};

/** Sends what `from` has, as a sync does. */
async function send(from: string, revision: number, remoteHead: string | null): Promise<GitIntermediateCheckpoint> {
  const captured = await createGitIntermediateCheckpoint({ repositoryPath: from, spaceId: 'storefront', revision });
  await remote().publishCheckpoint({ repositoryPath: from, binding, checkpointRef: captured.checkpointRef, headCommit: captured.headCommit, remoteHead });
  return captured;
}
/** Another machine's new checkout of `version`. `restored`: whether it differs from its commit, so that the rest is put
 * in place too. */
async function receive(version: GitIntermediateCheckpoint, restored = true): Promise<string> {
  const home = await folder('machine'), directory = join(home, 'checkout');
  await acquireCheckout({
    name: 'storefront', directory, source: { remote: ADDRESS, ref: restored ? version.checkpointRef : 'refs/heads/main', commit: version.worktreeCommit, layers: [version.headCommit, version.indexCommit, version.trackedWorktreeCommit].filter(layer => layer !== null) },
    fixed: restored, requiresFiltersOrSubmodules: false, signal: new AbortController().signal, hydrateLfs: async () => {}, submoduleEnvironments: async () => [], store: join(home, 'stores/origin.git'), seed: null, place: from => rename(from, directory),
    host: { root: home, ensureDaemon: async () => { throw new Error('Git acquisition must not start a daemon'); }, gitEnvironment: async () => ({}) },
  });
  if (restored) await restoreGitIntermediateCheckpoint({ repositoryPath: directory, checkpoint: version, branch: 'main' });
  // A repository Git itself finds whole, which names each commit it ends at once.
  expect(tried(directory, ['fsck', '--connectivity-only', '--no-dangling'])).toMatchObject({ code: 0 });
  const boundaries = (await readFile(join(directory, '.git/shallow'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  expect(boundaries).toEqual([...new Set(boundaries)]);
  return directory;
}

describe('what a workspace has arrives on another machine, and goes on from there', () => {
  it('a workspace the cloud just made, whose base, HEAD, index and files are one commit', async () => {
    const origin = await folder('origin'), there = cloud('ours.git');
    git(origin, 'init', '--quiet', '-b', 'main');
    await commit(origin, 'prices.txt', 'rye 4\n');
    const base = await commit(origin, 'prices.txt', 'rye 5\n'), tree = git(origin, 'rev-parse', 'HEAD^{tree}');
    git(there.path, 'fetch', '--quiet', '--depth', '1', '--update-shallow', `file://${origin}`, 'main:refs/heads/main');
    redirectArtifacts(there.url, ADDRESS);
    const made = await receive({ checkpointRef: 'refs/heads/main', headCommit: base, branch: 'main', indexCommit: base, trackedWorktreeCommit: base, worktreeCommit: base, indexTree: tree, worktreeTree: tree }, false);
    expect(git(made, 'status', '--porcelain=v2')).toBe('');
    await writeFile(join(made, 'costs.txt'), 'flour 1\n');
    expect(await files(await receive(await send(made, 1, base)))).toEqual(await files(made));
    await commit(made, 'next.txt', 'baked here\n');
    expect(await files(await receive(await send(made, 2, base)))).toEqual(await files(made));
  }, 120_000);

  it('a merge with a conflict is sent once it is resolved, and named until then', async () => {
    const checkout = await folder('checkout'), there = cloud('ours.git');
    git(checkout, 'init', '--quiet', '-b', 'main');
    await conflict(checkout);
    redirectArtifacts(there.url, ADDRESS);
    const status = git(checkout, 'status', '--porcelain=v2');
    // Git's index has no tree while a file is in conflict, for `git stash` neither.
    await expect(send(checkout, 1, null)).rejects.toThrow('prices.txt: unmerged');
    expect(tried(checkout, ['stash', 'create']).code).not.toBe(0);
    expect(git(checkout, 'status', '--porcelain=v2')).toBe(status);
    await writeFile(join(checkout, 'prices.txt'), 'rye 5.50\n');
    git(checkout, 'commit', '--quiet', '-am', 'Both prices');
    const arrived = await receive(await send(checkout, 2, null));
    expect(await files(arrived)).toEqual(await files(checkout));
  }, 120_000);

  for (const [name, make] of Object.entries(states)) it(name, async () => {
    const checkout = await folder('checkout'), there = cloud('ours.git');
    git(checkout, 'init', '--quiet', '-b', 'main');
    await make(checkout);
    redirectArtifacts(there.url, ADDRESS);
    const status = git(checkout, 'status', '--porcelain=v2');
    const first = await send(checkout, 1, null);
    expect(git(checkout, 'status', '--porcelain=v2')).toBe(status);
    const second = await receive(first);
    expect(await files(second)).toEqual(await files(checkout));
    expect(tried(second, ['rev-parse', '--verify', '--quiet', 'HEAD']).output).toBe(tried(checkout, ['rev-parse', '--verify', '--quiet', 'HEAD']).output);
    expect(git(second, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');

    // Work goes on there: a commit and a file nobody added, and both come back.
    await commit(second, 'next.txt', 'baked here\n');
    await writeFile(join(second, 'loose.txt'), 'not added\n');
    const third = await receive(await send(second, 2, first.headCommit));
    expect(await files(third)).toEqual(await files(second));
    expect(git(third, 'rev-parse', 'HEAD')).toBe(git(second, 'rev-parse', 'HEAD'));
    expect(git(third, 'status', '--porcelain=v2')).toBe(git(second, 'status', '--porcelain=v2'));
  }, 120_000);
});
