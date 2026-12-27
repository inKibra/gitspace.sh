// A workspace's review (`workspace.review.*`): a holder asks, people look and say what they think of that version, and
// whose a file's change is stays with whoever held the handle when it was made. Read from the cloud copy alone: there is
// no Review Guide here, and GitHub only where somebody's word goes to their pull request.
import { env, runInDurableObject } from 'cloudflare:test';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import type { RepositoryDiffView } from '@gitspace/protocol/inspector-contract';
import type { WorkspaceReview, WorkspaceReviewOwners, WorkspaceReviewWait } from '@gitspace/protocol/rpc-contract';
import { afterEach, expect, it, vi } from 'vitest';
import { client, project, rpc, type TestClient } from './assistant-fixtures.js';
import { workspaceRepositories } from '@gitspace/protocol/workspace-repositories';
import { readInspectorContext } from '../src/account-inspector-data.js';
import { cloudRepositoryTree, missingHistory, withCloudCheckout } from '../src/cloud-repository.js';
import { index, workspaces } from './board-fixtures.js';
import { http, HttpResponse } from 'msw';
import { commentWindow, storedNotes } from './fixtures/notes.js';
import { browser } from './fixtures/passkeys.js';
import { network } from './network.js';
import { actAs } from './principals.js';

afterEach(() => vi.restoreAllMocks());

const hex = (n: number): string => n.toString(16).padStart(40, '0');
/** A repository in memory, which stands for the workspace's and the project's cloud copy. */
function repository() {
  const blobs = new Map<string, string>(), trees = new Map<string, ArtifactsTreeEntry[]>(), commits = new Map<string, { tree: string; parents: string[] }>();
  let last = 0, main = '', forked = '';
  const blobOf = (text: string): string => {
    const known = [...blobs].find(([, held]) => held === text)?.[0];
    if (known !== undefined) return known;
    const oid = hex(++last);
    blobs.set(oid, text);
    return oid;
  };
  /** A folder's tree, and those of the folders in it. */
  const treeOf = (files: Record<string, string>): string => {
    const oid = hex(++last), names = Map.groupBy(Object.entries(files), ([path]) => path.split('/')[0]!);
    trees.set(oid, [...names].map(([name, held]): ArtifactsTreeEntry => {
      const below = held.filter(([path]) => path !== name);
      return below.length ? { name, hash: treeOf(Object.fromEntries(below.map(([path, text]) => [path.slice(name.length + 1), text]))), mode: '040000', type: 'tree' } : { name, hash: blobOf(held[0]![1]), mode: '100644', type: 'blob' };
    }));
    return oid;
  };
  const identity = { name: 'Fixture', email: 'fixture@example.invalid' };
  const readCommit = async (hash: string) => {
    const commit = commits.get(hash);
    return commit ? { hash, treeHash: commit.tree, message: hash, author: identity, committer: identity, parents: commit.parents, authoredAt: 1, committedAt: 1 } : null;
  };
  vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockImplementation(async (_repository, hash) => readCommit(hash));
  vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockImplementation(async (repository, ref) => ref !== 'main' ? null : repository.startsWith('workspace-') ? forked : main);
  vi.spyOn(ArtifactsCodeStore.prototype, 'log').mockImplementation(async (_repository, start) => { const found = await readCommit(start); return found ? [found] : []; });
  vi.spyOn(ArtifactsCodeStore.prototype, 'reader').mockImplementation(() => ({
    readTree: async (oid) => trees.get(oid) ?? [],
    readBlob: async (oid) => { const text = blobs.get(oid); return text === undefined ? null : new Blob([text]); },
    readCommit, log: async () => [], close: async () => {},
  }));
  return {
    commit(files: Record<string, string>, parents: string[] = []): string {
      const tree = treeOf(files), hash = hex(++last);
      commits.set(hash, { tree, parents });
      return hash;
    },
    /** The project's base branch; a workspace's copy keeps the first, as the fork it is. */
    setMain: (hash: string): void => { main = hash; forked ||= hash; },
    treeOf: (hash: string): string => commits.get(hash)?.tree ?? '',
  };
}

const placement = (workspaceId: string) => env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);
async function person(projectId: string, roleId: string): Promise<TestClient> {
  const one = await client(['rpc.read', 'rpc.write', 'operator.decide']);
  await index().putProjectMember({ projectId, principalId: one.principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  return one;
}
/** The value a call answers; it throws the refusal's words. */
async function call<T>(from: TestClient, path: string, input: object): Promise<T> {
  const { status, body } = await rpc(from, path, input) as { status: number; body: { status: 'ok'; value: T } | { status: 'error'; error: { data: { message: string } } } };
  if (status === 403) throw new Error('Refused');
  if (body.status === 'error') throw new Error(body.error.data.message);
  return body.value;
}

/** Riverbend's prices, changed by Maya, who holds the workspace: `commit` makes its newest commit. */
async function reviewed(repositoryReference: string | null = null) {
  const theo = await client(['rpc.read', 'rpc.write', 'operator.decide']), { projectId } = await project(theo.principalId, undefined, repositoryReference);
  const id = (await workspaces(projectId, ['prices']))('prices');
  const [maya, sam] = [await person(projectId, 'engineer'), await person(projectId, 'viewer')], code = repository();
  const files = { 'menu.ts': 'rye 4\nspelt 5\nwheat 3\n', 'oven.ts': 'degrees 230\n' }, start = code.commit(files);
  code.setMain(start);
  const commit = async (changed: Record<string, string>, parents = [start]): Promise<string> => {
    const hash = code.commit(changed, parents), tree = code.treeOf(hash);
    const checkpoint = { checkpointRef: `refs/gitspace/spaces/${id}/checkpoints`, headCommit: hash, branch: 'prices', indexCommit: hash, trackedWorktreeCommit: hash, worktreeCommit: hash, indexTree: tree, worktreeTree: tree };
    await runInDurableObject(placement(id), (_instance, state) => {
      state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_code_snapshot(singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL)');
      state.storage.sql.exec('INSERT OR REPLACE INTO runtime_code_snapshot(singleton,checkpoint) VALUES(1,?)', JSON.stringify(checkpoint));
    });
    return hash;
  };
  await commentWindow(id);
  await index().claimHandle({ workspaceId: id, principalId: maya.principalId, via: 'claim' });
  const get = (from: TestClient) => call<WorkspaceReview>(from, 'workspace.review.get', { workspaceId: id });
  const ask = (from: TestClient, ...people: TestClient[]) => call<WorkspaceReview>(from, 'workspace.review.ask', { workspaceId: id, people: people.map(({ principalId }) => principalId) });
  const mark = (from: TestClient, version: number, decision: 'lgtm' | 'changes', note: string | null = null) => call<WorkspaceReview>(from, 'workspace.review.mark', { workspaceId: id, version, decision, note });
  const listed = async (from: TestClient) => (await call<WorkspaceReviewWait[]>(from, 'workspace.review.list', {})).filter(({ workspaceId }) => workspaceId === id);
  return { projectId, id, maya, theo, sam, code, files, start, commit, get, ask, mark, listed };
}

/** The person's GitHub account, as connecting it leaves it. */
const connected = (person: TestClient, login: string) => runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => {
  state.storage.sql.exec("INSERT INTO github_person_tokens(principal_id, kind, login, sealed_json, revision, expires_at, refresh_expires_at, created_at) VALUES (?, 'fine-grained', ?, '{}', 1, NULL, NULL, 0)", person.principalId, login);
});

it('knows from the base’s CODEOWNERS who has to look at which files, and what is still missing', async () => {
  const { id, maya, theo, sam, code, files, start, commit, get, ask, mark } = await reviewed();
  await Promise.all([connected(maya, 'maya-bakes'), connected(theo, 'Theo-Bakes'), connected(sam, 'sam-reads')]);
  const base = {
    ...files, 'CODEOWNERS': '* @sam-reads\n',
    '.github/CODEOWNERS': ['* @theo-bakes', '*.md @Sam-Reads @riverbend/writers', '/oven.ts @maya-bakes', '/menu.ts', 'src/[ab].ts @sam-reads', '/till/ @riverbend/till'].join('\n'),
  };
  const main = code.commit(base, [start]);
  code.setMain(main);
  // What the workspace itself writes into CODEOWNERS doesn't count: the base's does.
  const first = { ...base, '.github/CODEOWNERS': '* @maya-bakes\n', 'menu.ts': 'rye 5\n', 'oven.ts': 'degrees 240\n', 'notes.md': 'Rye first.\n', 'till/sum.ts': 'sum\n' };
  await commit(first, [main]);
  const owners = await call<WorkspaceReviewOwners>(maya, 'workspace.review.owners', { workspaceId: id });
  expect(owners).toMatchObject({ you: 0, byLead: 1, unowned: 1, outside: [{ owner: '@riverbend/till', fileCount: 1 }], codeowners: [{ path: '.github/CODEOWNERS', problem: null, skipped: [{ line: 5, text: 'src/[ab].ts @sam-reads' }] }] });
  // Maya made the oven's change and may not move work into Ship: a Lead looks at it, as Theo is.
  expect(owners.people.find(({ principalId }) => principalId === theo.principalId)).toMatchObject({ fileCount: 1 });
  expect(owners.people.find(({ principalId }) => principalId === sam.principalId)).toMatchObject({ fileCount: 1 });
  expect(owners.people.some(({ principalId }) => principalId === maya.principalId)).toBe(false);

  await ask(maya, theo);
  // Theo looks at his own, as a Lead at the oven, and at the till's, since nobody of its team is here.
  expect((await get(theo)).you).toMatchObject({ toLook: 3, files: ['.github/CODEOWNERS', 'oven.ts', 'till/sum.ts'] });
  const states = async () => Object.fromEntries((await get(maya)).needs.map(({ pattern, state }) => [pattern, state]));
  expect(await states()).toEqual({ '*': 'waiting', '*.md': 'waiting', '/oven.ts': 'waiting', '/till/': 'waiting' });
  // One of a line's owners is enough, asked or not; the author's own word isn't. For the till only who is asked speaks.
  await mark(maya, 1, 'lgtm');
  await mark(sam, 1, 'lgtm');
  expect(await states()).toEqual({ '*': 'waiting', '*.md': 'lgtm', '/oven.ts': 'waiting', '/till/': 'waiting' });
  await ask(maya, theo, sam);
  expect(await states()).toMatchObject({ '/till/': 'lgtm' });
  await mark(theo, 1, 'lgtm');
  expect(Object.values(await states())).toEqual(['lgtm', 'lgtm', 'lgtm', 'lgtm']);

  // Only the notes change: Sam is asked again, Theo isn't.
  await commit({ ...first, 'notes.md': 'Spelt first.\n' }, [main]);
  const second = await ask(maya, theo, sam);
  expect(second.people.find(({ principalId }) => principalId === theo.principalId)).toMatchObject({ said: { decision: 'lgtm', version: 1 }, toLook: 0 });
  expect(second.people.find(({ principalId }) => principalId === sam.principalId)).toMatchObject({ said: null, toLook: 1 });
  expect(await states()).toMatchObject({ '*': 'lgtm', '*.md': 'waiting' });
});

it('takes the word of a file’s only owner on their own change, when they may move work into Ship', async () => {
  const { id, theo, sam, code, files, start, commit, get, ask, mark } = await reviewed();
  await connected(theo, 'theo-bakes');
  const main = code.commit({ ...files, 'CODEOWNERS': '/oven.ts @theo-bakes\n' }, [start]);
  code.setMain(main);
  await index().takeOverHandle({ workspaceId: id, principalId: theo.principalId });
  await commit({ ...files, 'CODEOWNERS': '/oven.ts @theo-bakes\n', 'oven.ts': 'degrees 240\n', 'menu.ts': 'rye 5\n' }, [main]);
  expect(await call(theo, 'workspace.review.owners', { workspaceId: id })).toMatchObject({ people: [], outside: [], you: 1, unowned: 1 });
  await ask(theo, sam);
  await mark(sam, 1, 'lgtm');
  expect((await get(theo)).needs).toMatchObject([{ pattern: '/oven.ts', people: [{ principalId: theo.principalId }], state: 'waiting' }]);
  expect((await mark(theo, 1, 'lgtm')).needs).toMatchObject([{ state: 'lgtm' }]);
});

it('asks somebody to look at what is committed, who says LGTM without the handle; the next version waits for what changed', async () => {
  const { id, maya, theo, sam, files, commit, get, ask, mark, listed } = await reviewed();
  await expect(ask(maya, theo)).rejects.toThrow('Nothing is committed here yet');
  await commit({ ...files, 'menu.ts': 'rye 4\nspelt 6\nwheat 3\n', 'prices.csv': 'rye,4\n' });
  expect(await get(sam)).toMatchObject({ version: null, people: [], changed: 2, uncommitted: 0, problem: null });
  // Asking is the holders'.
  await expect(ask(theo, sam)).rejects.toThrow();
  await expect(ask(maya, maya)).rejects.toThrow('Ask somebody else');

  const asked = await ask(maya, theo);
  expect(asked).toMatchObject({ version: { n: 1, askedBy: { principalId: maya.principalId }, fileCount: 2, files: [{ path: 'menu.ts', status: 'modified', additions: 1, deletions: 1 }, { path: 'prices.csv', status: 'added' }] }, changed: 0 });
  expect(asked.people).toMatchObject([{ principalId: theo.principalId, asked: true, here: true, ownFiles: 0, said: null }]);
  // On the lists of whoever is asked and of the holder, and on nobody else's.
  expect(await listed(theo)).toMatchObject([{ workspaceId: id, version: 1, people: [{ principalId: theo.principalId, said: null, toLook: 2, again: false }] }]);
  expect(await listed(maya)).toHaveLength(1);
  expect(await listed(sam)).toEqual([]);
  // Asking moves it from Work into Review, for whoever may: Maya, an Engineer.
  expect((await index().directorySnapshot()).workspaces.find((workspace) => workspace.id === id)?.phase).toBe('review');

  // Whoever sees the workspace may say so, asked or not, whatever their role.
  await mark(sam, 1, 'lgtm');
  expect((await mark(theo, 1, 'lgtm', ' Reads well ')).people).toMatchObject([
    { principalId: theo.principalId, asked: true, said: { decision: 'lgtm', note: 'Reads well', noteId: null } }, { principalId: sam.principalId, asked: false, said: { decision: 'lgtm' } },
  ]);
  expect((await listed(maya))[0]?.people.map(({ said }) => said)).toEqual(['lgtm', 'lgtm']);

  await commit({ ...files, 'menu.ts': 'rye 4\nspelt 7\nwheat 3\n', 'prices.csv': 'rye,4\n' });
  expect(await get(theo)).toMatchObject({ version: { n: 1 }, changed: 1 });
  expect(await ask(maya, theo)).toMatchObject({ version: { n: 2 }, changed: 0, people: [{ principalId: theo.principalId, said: null, before: { decision: 'lgtm', version: 1 }, toLook: 1 }] });
  await expect(mark(theo, 1, 'lgtm')).rejects.toThrow('Version 2 is out');

  // Asking nobody takes the request back.
  expect((await ask(maya)).people).toEqual([]);
  expect(await listed(theo)).toEqual([]);
});

it('lets an LGTM stand while its files read the same, and shows what changed in the others since', async () => {
  const { id, maya, theo, sam, files, commit, get, ask, mark, listed } = await reviewed();
  const since = (from: TestClient) => call<RepositoryDiffView>(from, 'workspace.review.since', { workspaceId: id });
  await commit({ ...files, 'menu.ts': 'rye 4\nspelt 6\nwheat 3\n', 'prices.csv': 'rye,4\n' });
  await ask(maya, theo, sam);
  await expect(since(theo)).rejects.toThrow('no earlier version');
  await mark(theo, 1, 'lgtm');
  await mark(sam, 1, 'changes', 'Spelt costs 7');

  await commit({ ...files, 'menu.ts': 'rye 4\nspelt 7\nwheat 3\n', 'prices.csv': 'rye,4\n' });
  await ask(maya, theo, sam);
  // The prices stand; the menu is shown as it changed since version 1, not since the base.
  expect(await get(theo)).toMatchObject({ version: { n: 2, fileCount: 2 }, you: { toLook: 1, files: ['menu.ts'], since: 1 } });
  const changed = await since(theo);
  expect(changed.files.map(({ path }) => path)).toEqual(['menu.ts']);
  expect(changed.patch).toContain('-spelt 6\n+spelt 7\n');
  expect(await listed(maya)).toMatchObject([{ version: 2, people: [{ principalId: theo.principalId, said: null, toLook: 1, again: true }, { principalId: sam.principalId, said: null, toLook: 1, again: true }] }]);
  await mark(theo, 2, 'lgtm');

  // One of the changes is taken back: Theo has nothing left to look at, and Sam, who wanted changes, looks again.
  await commit({ ...files, 'menu.ts': 'rye 4\nspelt 7\nwheat 3\n' });
  const third = await ask(maya, theo, sam);
  expect(third.people).toMatchObject([{ principalId: theo.principalId, said: { decision: 'lgtm', version: 2 }, before: null, toLook: 0 }, { principalId: sam.principalId, said: null, before: { decision: 'changes', version: 1 }, toLook: 1 }]);
  expect(await listed(theo)).toMatchObject([{ people: [{ said: 'lgtm' }, { said: null }] }]);
  // Whoever isn't asked any more, and whose word doesn't stand, has no part in it.
  expect((await ask(maya, theo)).people.map(({ principalId }) => principalId)).toEqual([theo.principalId]);
});

it('counts nothing as changed where only a newer base was taken in, merged or rebased onto', async () => {
  const { maya, theo, code, files, start, commit, get, ask, mark } = await reviewed();
  const mine = { 'menu.ts': 'rye 4\nspelt 6\nwheat 3\n' };
  const head = await commit({ ...files, ...mine });
  await ask(maya, theo);
  await mark(theo, 1, 'lgtm');
  const moved = code.commit({ ...files, 'hours.md': 'nine to five\n' }, [start]);
  code.setMain(moved);
  await commit({ ...files, ...mine, 'hours.md': 'nine to five\n' }, [head, moved]);
  expect(await get(maya)).toMatchObject({ changed: 0, problem: null, people: [{ said: { decision: 'lgtm' } }] });
  await commit({ ...files, ...mine, 'hours.md': 'nine to five\n' }, [moved]);
  expect(await get(maya)).toMatchObject({ changed: 0, problem: null, people: [{ said: { decision: 'lgtm' } }] });
});

it('counts only what the workspace changed when it took in a base newer than the project’s copy, once that is here', async () => {
  const { projectId, maya, code, files, start, commit, get } = await reviewed(), mine = 'rye 5\n';
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const others = { ...files, 'hours.md': 'nine to five\n', 'till.ts': 'sum\n' }, origin = code.commit(others, [start]);
  await commit({ ...others, 'menu.ts': mine }, [origin]);
  expect(await get(maya)).toMatchObject({ changed: 3 });
  // The origin's head is noted, and its commits are here: Update base has moved nothing.
  await authority.recordRemoteHeads([{ branch: 'main', head: origin }], 'cloud');
  expect((await authority.getProject())?.remote).toMatchObject({ head: origin, behind: true, held: true });
  expect(await get(maya)).toMatchObject({ changed: 1, problem: null });
});

it('compares with a head only the cloud read: one a computer read says that the copy is behind, and nothing else', async () => {
  const { projectId, maya, theo, code, files, start, commit, get, ask } = await reviewed();
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`), changed = { ...files, 'menu.ts': 'rye 5\n' };
  const mine = await commit(changed, [start]), read = async () => (await authority.getProject())?.remote;
  for (const head of [mine, code.commit(changed, [start])]) {
    await authority.recordRemoteHeads([{ branch: 'main', head }], 'computer');
    expect(await read()).toMatchObject({ head, behind: true });
    expect((await read())?.held).toBeUndefined();
    expect(await get(maya)).toMatchObject({ changed: 1 });
  }
  // Nor does it take away what the cloud read once it reads again.
  const origin = code.commit({ ...files, 'hours.md': 'nine to five\n' }, [start]);
  await authority.recordRemoteHeads([{ branch: 'main', head: origin }], 'cloud');
  expect(await read()).toMatchObject({ head: origin, held: true });
  expect((await ask(maya, theo)).people).toMatchObject([{ principalId: theo.principalId, toLook: 1 }]);
});

it('compares with the copy where the origin rewrote its base and the workspace still builds on what it replaced', async () => {
  const { projectId, maya, code, files, start, commit, get } = await reviewed();
  const replaced = { ...files, 'hours.md': 'nine to five\n' }, copy = code.commit(replaced, [start]), rewritten = code.commit({ ...files, 'hours.md': 'ten to six\n' }, [start]);
  code.setMain(copy);
  await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).recordRemoteHeads([{ branch: 'main', head: rewritten }], 'cloud');
  await commit({ ...replaced, 'menu.ts': 'rye 5\n' }, [copy]);
  expect(await get(maya)).toMatchObject({ changed: 1 });
  await commit({ ...files, 'hours.md': 'ten to six\n', 'menu.ts': 'rye 5\n' }, [rewritten]);
  expect(await get(maya)).toMatchObject({ changed: 1 });
});

it('says what is wrong where earlier commits never reached the cloud, and names them to the computer that asks', async () => {
  const { projectId, id, maya, files, start, commit, get } = await reviewed(), lost = 'f'.repeat(40);
  const cut = await commit({ ...files, 'menu.ts': 'rye 5\n' }, [lost]);
  expect((await get(maya)).problem).toBe('What changed since main can’t be shown yet: earlier commits of this branch haven’t reached GitSpace. The computer they were made on sends them by itself once it’s online. If this stays, push the branch and start a new workspace from it.');
  const source = await readInspectorContext(env, env.ACCOUNT_ID, id, projectId), { repoId } = workspaceRepositories(source.workspace)[0]!;
  expect(await missingHistory(env, source, repoId, cut)).toEqual([lost]);
  // Nothing is missing from a branch that meets its base, and a head that isn't here yet comes with its own save.
  expect(await missingHistory(env, source, repoId, await commit(files, [start]))).toEqual([]);
  expect(await missingHistory(env, source, repoId, 'e'.repeat(40))).toEqual([]);
});

it.each([
  { branch: 'with another root', older: [], before: 'This branch shares no commit with main, so there is nothing to compare it with' },
  { branch: 'whose base is older than what the cloud keeps', older: ['f'.repeat(40)], before: expect.stringContaining('haven’t reached GitSpace') },
])('compares a branch $branch with where the workspace began, and says so to who looks and in Files', async ({ older, before }) => {
  const { projectId, id, maya, theo, files, code, commit, get, ask } = await reviewed();
  const root = code.commit(files, older), began = code.commit({ ...files, 'menu.ts': 'rye 4\n' }, [root]);
  await commit({ ...files, 'menu.ts': 'rye 5\n' }, [began]);
  expect((await get(maya)).problem).toEqual(before);
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const held = (await authority.listWorkspaces()).find(workspace => workspace.id === id)!;
  await authority.putWorkspace({ ...held, sourceCommit: began, expectedRevision: held.revision });
  const problem = 'This branch can’t be compared with its base, so only what changed since this workspace began is shown';
  expect(await get(maya)).toMatchObject({ changed: 1, problem });
  await ask(maya, theo);
  expect(await get(theo)).toMatchObject({ changed: 0, problem, you: { toLook: 1, files: ['menu.ts'] } });
  const source = await readInspectorContext(env, env.ACCOUNT_ID, id, projectId);
  const tree = await withCloudCheckout(env, env.ACCOUNT_ID, source, 'base', null, checkout => cloudRepositoryTree(checkout, 'base', null, true));
  expect(tree.map(({ path, status, comparedWith }) => [path, status, comparedWith])).toEqual([['menu.ts', 'modified', 'start'], ['oven.ts', 'clean', 'start']]);
  // Rewritten above where it began, the computer still has what is missing: nothing is passed off as the whole.
  await commit({ ...files, 'menu.ts': 'rye 6\n' }, ['d'.repeat(40)]);
  expect((await get(maya)).problem).toContain('haven’t reached GitSpace');
});

it('asks nobody who made all of the changes: their LGTM would count for none', async () => {
  const { projectId, id, maya, theo, sam, files, commit, ask } = await reviewed();
  await commit({ ...files, 'oven.ts': 'degrees 240\n' });
  await index().takeOverHandle({ workspaceId: id, principalId: theo.principalId });
  await expect.poll(async () => (await placement(id).review({ projectId, workspaceId: id })).hands.length).toBe(1);
  await expect(ask(theo, maya)).rejects.toThrow('made all of these changes');
  expect((await ask(theo, sam)).people).toMatchObject([{ principalId: sam.principalId, toLook: 1 }]);
});

it('knows whose a file’s change is by who held the workspace when it was made, not by who holds it now', async () => {
  const { projectId, id, maya, theo, commit, ask, mark } = await reviewed();
  await commit({ 'menu.ts': 'rye 4\nspelt 6\nwheat 3\n', 'oven.ts': 'degrees 240\n' });
  // Theo takes over to change the oven, and asks Maya: the menu is hers, the oven his.
  await index().takeOverHandle({ workspaceId: id, principalId: theo.principalId });
  await expect.poll(async () => (await placement(id).review({ projectId, workspaceId: id })).hands.length).toBe(1);
  await commit({ 'menu.ts': 'rye 4\nspelt 6\nwheat 3\n', 'oven.ts': 'degrees 235\n' });
  expect((await ask(theo, maya)).people).toMatchObject([{ principalId: maya.principalId, ownFiles: 1 }]);
  expect((await mark(theo, 1, 'lgtm')).people.find(({ principalId }) => principalId === theo.principalId)).toMatchObject({ asked: false, ownFiles: 1 });
  // A later version keeps it for what reads the same, and Theo's word stands: only a file of his own came.
  await commit({ 'menu.ts': 'rye 4\nspelt 6\nwheat 3\n', 'oven.ts': 'degrees 235\n', 'hours.md': 'From seven.\n' });
  expect((await ask(theo, maya)).people).toMatchObject([{ principalId: maya.principalId, ownFiles: 1, toLook: 2 }, { principalId: theo.principalId, ownFiles: 2, said: { decision: 'lgtm', version: 1 } }]);
});

it('keeps the version, and what was said of it, when the base is merged in and the changes read the same', async () => {
  const { maya, theo, files, code, start, commit, get, ask, mark } = await reviewed();
  const loaves = (first: string, last: string): string => `${first}${['spelt', 'wheat', 'oat', 'corn', 'malt'].map((name) => `${name} 3\n`).join('')}rye ${last}\n`;
  const long = code.commit({ ...files, 'menu.ts': loaves('', '4') }, [start]);
  code.setMain(long);
  await commit({ ...files, 'menu.ts': loaves('', '5') }, [long]);
  await ask(maya, theo);
  await mark(theo, 1, 'lgtm');
  // Somebody else put lines at the top of the file on the base: the change stands elsewhere now, and reads the same.
  const main = code.commit({ ...files, 'menu.ts': loaves('baguette 2\nroll 1\n', '4') }, [long]);
  code.setMain(main);
  await commit({ ...files, 'menu.ts': loaves('baguette 2\nroll 1\n', '5') }, [main]);
  expect(await get(theo)).toMatchObject({ version: { n: 1 }, changed: 0, people: [{ said: { decision: 'lgtm' } }] });
  expect(await ask(maya, theo)).toMatchObject({ version: { n: 1 }, people: [{ principalId: theo.principalId, said: { decision: 'lgtm' } }] });
});

it('leaves what needs to change as a note for the holders, together with the mark or not at all', async () => {
  const { projectId, id, maya, theo, sam, files, commit, get, ask, mark } = await reviewed(), workspace = { projectId, workspaceId: id };
  await commit({ ...files, 'oven.ts': 'degrees 260\n' });
  await ask(maya, theo);
  await expect(mark(theo, 1, 'changes')).rejects.toThrow('Say what needs to change');
  await expect(mark(maya, 1, 'changes', 'Too hot')).rejects.toThrow('You hold this workspace');
  const [said] = (await mark(theo, 1, 'changes', '260 is too hot for rye')).people;
  const [note] = await storedNotes(workspace);
  expect(note).toMatchObject({ author: theo.principalId, text: '260 is too hot for rye', state: 'open' });
  expect(said).toMatchObject({ principalId: theo.principalId, said: { decision: 'changes', note: '260 is too hot for rye', noteId: note?.noteId } });
  // A version nobody asked about leaves no note either.
  await expect(mark(sam, 2, 'changes', 'Cooler')).rejects.toThrow('Version 1 is out');
  expect(await storedNotes(workspace)).toHaveLength(1);
  expect((await get(maya)).people).toHaveLength(1);
});

it('asks nobody who left, and takes no word from a bot or from a client that may not decide for its person', async () => {
  const { projectId, maya, theo, sam, files, commit, ask, mark, get, listed, id } = await reviewed();
  await commit({ ...files, 'oven.ts': 'degrees 240\n' });
  const outsider = await client(['rpc.read', 'rpc.write']);
  await expect(ask(maya, outsider)).rejects.toThrow('isn’t in the project');
  await ask(maya, theo, sam);
  await mark(sam, 1, 'lgtm');
  await index().leaveHandles({ principalId: sam.principalId, projectId, leftAt: Date.now(), people: [maya.principalId, theo.principalId], by: maya.principalId });
  expect((await listed(maya))[0]?.people.map(({ principalId }) => principalId)).toEqual([theo.principalId]);
  expect((await get(maya)).people.find(({ principalId }) => principalId === sam.principalId)).toMatchObject({ here: false, said: { decision: 'lgtm' } });

  const reader = await client(['rpc.read', 'rpc.write']);
  await index().putProjectMember({ projectId, principalId: reader.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  expect((await rpc(reader, 'workspace.review.mark', { workspaceId: id, version: 1, decision: 'lgtm', note: null })).status).toBe(403);
  await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => { state.storage.sql.exec("UPDATE principals SET kind='bot' WHERE principal_id=?", theo.principalId); });
  await expect(mark(theo, 1, 'lgtm')).rejects.toThrow('A bot can’t review');
});

it('says it on the pull request too, as the person and once, of the commits they looked at; what they said here stands', async () => {
  const { projectId, id, maya, commit, files, ask, get, mark } = await reviewed('https://github.com/crumb-co/storefront.git');
  const from = await browser(), sam: TestClient = { principalId: `p-sam-${crypto.randomUUID()}`, deviceId: from.deviceId, key: from.key };
  await actAs(sam.deviceId, sam.principalId, 'member');
  await index().putProjectMember({ projectId, principalId: sam.principalId, roleId: 'viewer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  const head = await commit({ ...files, 'menu.ts': 'rye 5\n' });
  await ask(maya, sam);
  const said = (caller: TestClient, decision: 'lgtm' | 'changes', note: string | null = null, version: number | null = 1) => call<{ line: string | null }>(caller, 'workspace.review.github', { workspaceId: id, version, decision, note }).then(({ line }) => line);
  // Before a pull request there is nothing to tell.
  expect(await said(sam, 'lgtm')).toBeNull();
  await env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`).link({ projectId, subject: { kind: 'pullRequest', number: 7 }, workspaceId: id, source: 'agent', detail: 'prices' });
  expect(await said(sam, 'lgtm')).toBe('Connect GitHub under Settings › Profile, and your LGTM counts there too.');

  const pull = { author: 'gitspace-crumb[bot]', sha: head, state: 'open' }, reviews: { by: string | null; commit_id: string; event: string; body: string }[] = [];
  let refuses: number | null = null;
  network.use(
    http.get('https://api.github.com/user', () => HttpResponse.json({ id: 7, login: 'Sam-Reads' })),
    http.get('https://api.github.com/repos/crumb-co/storefront/pulls/7', () => HttpResponse.json({ state: pull.state, user: { login: pull.author }, head: { sha: pull.sha } })),
    http.get('https://api.github.com/repos/crumb-co/storefront/pulls/7/reviews', () => HttpResponse.json(reviews.map(({ commit_id, event, body }) => ({ user: { login: 'sam-reads' }, commit_id, body, state: event === 'APPROVE' ? 'APPROVED' : 'CHANGES_REQUESTED' })))),
    http.post('https://api.github.com/repos/crumb-co/storefront/pulls/7/reviews', async ({ request }) => {
      if (refuses !== null) return HttpResponse.json({ message: 'Resource not accessible by personal access token' }, { status: refuses });
      reviews.push({ by: request.headers.get('authorization'), ...await request.json() as { commit_id: string; event: string; body: string } });
      return HttpResponse.json({ id: reviews.length });
    }),
  );
  const token = ['github', 'pat', crypto.randomUUID().replaceAll('-', '')].join('_');
  await env.CREDENTIALS.getByName(env.ACCOUNT_ID).setGitHubPersonToken(sam.principalId, token);
  await mark(sam, 1, 'lgtm');
  expect(await said(sam, 'lgtm')).toBe('#7 is approved on GitHub too.');
  expect(await said(sam, 'lgtm')).toBe('#7 is approved on GitHub too.');
  expect(reviews).toEqual([{ by: `Bearer ${token}`, commit_id: head, event: 'APPROVE', body: '' }]);
  // A holder looks at what is committed now, which has no version.
  expect(await said(sam, 'changes', 'Spelt is missing.', null)).toBe('#7 needs changes on GitHub too.');
  expect(reviews.at(-1)).toMatchObject({ commit_id: head, event: 'REQUEST_CHANGES', body: 'Spelt is missing.' });

  refuses = 403;
  expect(await said(sam, 'lgtm')).toBe('Your LGTM isn’t on #7 on GitHub: GitHub answered 403: Resource not accessible by personal access token');
  pull.sha = 'f'.repeat(40);
  expect(await said(sam, 'lgtm')).toBe('#7 has other commits on GitHub than you looked at, so your LGTM isn’t there.');
  pull.author = 'sam-reads';
  expect(await said(sam, 'lgtm')).toBe('#7 is your own on GitHub, where nobody reviews their own pull request.');
  pull.state = 'closed';
  expect(await said(sam, 'lgtm')).toBeNull();
  // Only the person's own browser gives their word on GitHub, not a client that acts for them.
  await expect(said(maya, 'lgtm')).rejects.toThrow('A review on GitHub is given in a signed-in GitSpace browser');
  expect(reviews).toHaveLength(2);
  expect((await get(sam)).people.find(({ principalId }) => principalId === sam.principalId)?.said).toMatchObject({ decision: 'lgtm', version: 1 });
});
