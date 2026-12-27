import { afterEach, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactsGitRemote } from '../src/artifacts-git-remote.js';
import { createHistoryRepairs } from '../src/missing-history.js';
import { redirectArtifacts, restoreGitConfiguration } from './artifacts-redirect.js';

const directories: string[] = [];
afterEach(() => { restoreGitConfiguration(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): string {
  const done = Bun.spawnSync(['git', '-c', 'user.name=Mina', '-c', 'user.email=mina@example.test', ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  return done.stdout.toString().trim();
}

/** A checkout whose branch `hours` holds "prices" and "hours" on top of "menu", and a remote that an earlier release sent
 * "menu" and, alone, "hours". */
function cutOff() {
  const directory = mkdtempSync(join(tmpdir(), 'gitspace-history-')), root = join(directory, 'checkout'), remote = join(directory, 'remote.git');
  directories.push(directory);
  git(directory, 'init', '-q', '-b', 'main', root); git(directory, 'init', '-q', '--bare', remote);
  // The storage takes commits whose parents arrive later, and does not hide them afterwards as git's own shallow file does.
  git(remote, 'config', 'receive.shallowUpdate', 'true');
  const commit = (name: string, content: string | Buffer = name) => { writeFileSync(join(root, name), content); git(root, 'add', name); git(root, 'commit', '-qm', name); return git(root, 'rev-parse', 'HEAD'); };
  const saved = 'refs/gitspace/spaces/hours/checkpoint', binding = { projectId: 'storefront', repository: 'workspace-hours' };
  redirectArtifacts(remote);
  const publication = new ArtifactsGitRemote({ credentials: async () => ({ remote: 'https://artifacts.invalid/repository', plaintext: 'offline', expiresAt: '2099-01-01T00:00:00.000Z' }) });
  const save = async (headCommit: string, remoteHead: string | null) => {
    git(root, 'update-ref', saved, headCommit);
    await publication.publishCheckpoint({ repositoryPath: root, binding, checkpointRef: saved, headCommit, remoteHead });
  };
  const refs = () => git(remote, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter(Boolean);
  /** Each commit of the saved branch as the storage has it, by its parents' ids, and the first one it lacks. */
  const history = () => {
    const subjects: string[] = [], missing: string[] = [], open = [git(remote, 'rev-parse', saved)];
    for (let hash = open.pop(); hash; hash = open.pop()) {
      if (Bun.spawnSync(['git', 'cat-file', '-e', hash], { cwd: remote }).exitCode !== 0) { missing.push(hash); continue; }
      const raw = git(remote, 'cat-file', 'commit', hash);
      subjects.push(raw.split('\n\n').slice(1).join('\n\n').trim());
      open.push(...[...raw.matchAll(/^parent ([0-9a-f]{40})$/gmu)].map(match => match[1]!));
    }
    return { subjects, missing };
  };
  const link = (head: string, watch?: { signal: AbortSignal }) => publication.linkHistory({ repositoryPath: root, binding, workspaceId: 'hours', head, missing: history().missing, watch });
  return { root, remote, saved, commit, save, refs, history, link };
}

it('sends what an earlier release left out, and moves nothing the workspace is read by', async () => {
  const f = cutOff();
  f.commit('menu'); const prices = f.commit('prices'), hours = f.commit('hours');
  await f.save(hours, null);
  expect(f.history()).toEqual({ subjects: ['hours'], missing: [prices] });
  const before = f.refs();
  expect(await f.link(hours)).toBe('sent');
  expect(f.history()).toEqual({ subjects: ['hours', 'prices', 'menu'], missing: [] });
  expect(f.refs().filter(ref => !ref.includes('/history/'))).toEqual(before);
  expect(f.refs().filter(ref => ref.includes('/history/'))).toEqual([`refs/gitspace/spaces/hours/history/${prices} ${prices}`]);
});

it('sends them though a snapshot in the storage, cut off as well, comes from the same history', async () => {
  const f = cutOff();
  f.commit('menu'); const prices = f.commit('prices'), snapshot = git(f.root, 'commit-tree', `${prices}^{tree}`, '-p', prices, '-m', 'snapshot');
  git(f.root, 'update-ref', 'refs/snapshot', snapshot);
  writeFileSync(join(f.root, '.git/cut'), `${snapshot}\n`);
  const done = Bun.spawnSync(['git', 'push', '-q', f.remote, `${snapshot}:refs/gitspace/spaces/cache-1/snapshot`], { cwd: f.root, env: { ...process.env, GIT_SHALLOW_FILE: join(f.root, '.git/cut') } });
  expect(done.exitCode).toBe(0);
  f.commit('hours'); const holidays = f.commit('holidays');
  await f.save(holidays, null);
  expect(await f.link(holidays)).toBe('sent');
  expect(f.history()).toEqual({ subjects: ['holidays', 'hours', 'prices', 'menu'], missing: [] });
});

it('leaves a save made at the same moment as it is', async () => {
  const f = cutOff();
  f.commit('menu'); f.commit('prices'); const hours = f.commit('hours');
  await f.save(hours, null);
  const next = f.commit('holidays');
  const [outcome] = await Promise.all([f.link(hours), f.save(next, hours)]);
  expect(outcome).toBe('sent');
  expect(git(f.remote, 'rev-parse', f.saved)).toBe(next);
  expect(f.history()).toEqual({ subjects: ['holidays', 'hours', 'prices', 'menu'], missing: [] });
});

it('leaves no name behind when it is cut short', async () => {
  const f = cutOff();
  f.commit('menu'); f.commit('prices'); const hours = f.commit('hours');
  await f.save(hours, null);
  const before = f.refs(), hook = join(f.remote, 'hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await expect(f.link(hours)).rejects.toThrow();
  expect(f.refs()).toEqual(before);
  rmSync(hook);
  await expect(f.link(hours, { signal: AbortSignal.abort(new Error('stopped')) })).rejects.toThrow('stopped');
  expect(f.refs()).toEqual(before);
  expect(await f.link(hours)).toBe('sent');
});

it('says when the checkout lacks the commits too, or they hold a file the storage cannot take', async () => {
  const f = cutOff();
  f.commit('menu'); f.commit('film', Buffer.alloc(32_000_001));
  git(f.root, 'rm', '-q', 'film'); git(f.root, 'commit', '-qm', 'no film');
  const hours = f.commit('hours');
  await f.save(hours, null);
  const before = f.refs();
  expect(await f.link(hours)).toBe('refused');
  rmSync(join(f.root, '.git/objects', f.history().missing[0]!.slice(0, 2), f.history().missing[0]!.slice(2)));
  expect(await f.link(hours)).toBe('absent');
  expect(f.refs()).toEqual(before);
  expect(existsSync(join(f.remote, 'hooks/pre-receive'))).toBe(false);
});

it('asks about one checkout at a time, and once per head', async () => {
  const f = cutOff(), database = new Database(':memory:'), asked: string[] = [];
  const first = f.commit('menu'), second = f.commit('prices');
  const started = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>();
  const checkout = (key: string, head: string, missing: readonly string[] = [], send: () => Promise<'sent' | 'absent' | 'refused'> = async () => 'sent') => () => ({
    key, root: f.root, head, send,
    missing: async () => { asked.push(`${key} ${head}`); started.resolve(); await answer.promise; return missing; },
  });
  const repairs = createHistoryRepairs(database, new AbortController().signal);
  const checks = Promise.all([repairs.check(checkout('hours', first)), repairs.check(checkout('prices', first)), repairs.check(checkout('hours', first))]);
  await started.promise;
  expect(asked).toEqual([`hours ${first}`]);
  answer.resolve();
  await checks;
  expect(asked).toEqual([`hours ${first}`, `prices ${first}`]);
  await repairs.check(checkout('hours', second));
  // Remembered across restarts.
  await createHistoryRepairs(database, new AbortController().signal).check(checkout('hours', second));
  expect(asked.slice(2)).toEqual([`hours ${second}`]);
  // Once, also where this computer cannot help.
  git(f.root, 'commit', '-q', '--amend', '-m', 'new prices');
  const rewritten = git(f.root, 'rev-parse', 'HEAD');
  for (let time = 0; time < 2; time++) await repairs.check(checkout('hours', rewritten, [second], async () => 'absent'));
  expect(asked.slice(3)).toEqual([`hours ${rewritten}`]);
});

it('completes a branch that an older release cut off after this one had found it whole, there and back again', async () => {
  const f = cutOff(), database = new Database(':memory:');
  // Every start is a new process, which finds only what the one before wrote down.
  const start = async (head: string) => createHistoryRepairs(database, new AbortController().signal).check(() => ({
    key: 'hours', root: f.root, head, missing: async () => f.history().missing, send: async () => f.link(head),
  }));
  /** What a release up to rc.148 does with a branch that was reset to `whole` and got two new commits: the last alone. */
  const cutByOlder = async (whole: string, name: string) => {
    git(f.root, 'reset', '-q', '--hard', whole);
    f.commit(name); const head = f.commit(`${name}, later`);
    await f.save(head, null);
    expect(f.history().missing).toHaveLength(1);
    return head;
  };
  const menu = f.commit('menu');
  await f.save(menu, null);
  await start(menu);
  // The cut head grew from the one known to be whole, as far as Git can tell.
  const first = await cutByOlder(menu, 'prices');
  await start(first);
  expect(f.history()).toEqual({ subjects: ['prices, later', 'prices', 'menu'], missing: [] });
  const second = await cutByOlder(first, 'hours');
  // rc.150 took such a head for whole and wrote that down.
  database.exec('CREATE TABLE IF NOT EXISTS whole_history (attachment TEXT PRIMARY KEY, head TEXT NOT NULL)');
  database.query("INSERT OR REPLACE INTO whole_history (attachment, head) VALUES ('hours', ?)").run(second);
  await start(second);
  expect(f.history()).toEqual({ subjects: ['hours, later', 'hours', 'prices, later', 'prices', 'menu'], missing: [] });
});

it('asks again when an answer fails, but not forever, and goes on with the next checkout', async () => {
  const f = cutOff(), head = f.commit('menu'), asked: string[] = [], repairs = createHistoryRepairs(new Database(':memory:'), new AbortController().signal);
  const send = async () => 'sent' as const;
  for (let time = 0; time < 5; time++) await repairs.check(() => ({ key: 'hours', root: f.root, head, send, missing: async () => { asked.push('hours'); throw new Error('Unknown operation'); } }));
  await repairs.check(() => ({ key: 'prices', root: f.root, head, send, missing: async () => { asked.push('prices'); return []; } }));
  expect(asked).toEqual(['hours', 'hours', 'hours', 'prices']);
});
